import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyChurnTrackerHeadOverlay,
  buildChurnTrackerModel,
  computeChurnAttemptCandidates,
  decodeKeygenBlockAbciResponse,
  decodeObservedTxInAbciResponse,
  decodeTxOutAbciResponse,
  encodeKeygenStoreKeyHex,
  encodeObservedTxInStoreKeyHex,
  encodeTxOutStoreKeyHex,
  hasSuperMajorityCount,
  parseMsgTssPoolTxSearchResults,
  parseTssKeygenTxSearchResults,
  resolveChurnConfig
} from '../shared/status/churn-tracker.js';

function makeNode(index, overrides = {}) {
  const suffix = String(index).padStart(4, '0');
  return {
    node_address: `thor1node${suffix}aaaa${suffix}`,
    status: 'Active',
    status_since: 28_766_910,
    active_block_height: 28_700_000,
    leave_height: 0,
    requested_to_leave: false,
    forced_to_leave: false,
    total_bond: '50000000000000', // 500,000 RUNE
    pub_key_set: {
      secp256k1: `thorpub1secp${suffix}zzzz${suffix}`
    },
    ...overrides
  };
}

const MAINNET_CONSTANTS = {
  int_64_values: {
    ChurnInterval: 43_200,
    ChurnRetryInterval: 720,
    KeygenRetryInterval: 100,
    AsgardSize: 20,
    DesiredValidatorSet: 120,
    NumberOfNewNodesPerChurn: 4,
    ChurnMigrateRounds: 5,
    FundMigrationInterval: 360,
    SigningTransactionPeriod: 300,
    MaxAbsentKeygenReporters: 1,
    HaltChurning: 0,
    PauseChurnOnSigningHalt: 1
  }
};

const MAINNET_MIMIR = {
  CHURNMIGRATEROUNDS: 2,
  FUNDMIGRATIONINTERVAL: 720,
  HALTCHURNING: 0,
  PAUSECHURNONSIGNINGHALT: 0
};

const SAMPLE_POOLS = [
  { asset: 'BTC.BTC', status: 'Available', balance_rune: '1000000000000', balance_asset: '1000000000', asset_tor_price: '10000000000000' }, // $100k
  { asset: 'ETH.ETH', status: 'Available', balance_rune: '500000000000', balance_asset: '15000000000', asset_tor_price: '300000000000' }, // $3k
  { asset: 'ETH.USDC-0XA0B8', status: 'Available', balance_rune: '500000000000', balance_asset: '50000000000000', asset_tor_price: '100000000' } // $1
];

const SAMPLE_NETWORK = {
  vaults_migrating: false,
  xmr_active_vault_ready: false,
  block_time_ms: 6000,
  rune_price_in_tor: '100000000' // $1.00
};

test('resolveChurnConfig applies mimir overrides (>= 0) over constants and clamps ChurnMigrateRounds >= 2', () => {
  const cfg = resolveChurnConfig(
    {
      ...MAINNET_MIMIR,
      CHURNMIGRATEROUNDS: 1, // clamped to 2
      FUNDMIGRATIONINTERVAL: 0, // explicit 0 = migration paused
      KEYGENRETRYINTERVAL: 0, // explicit 0 = disabled
      PAUSECHURNONSIGNINGHALT: 0, // explicit 0 overrides constant 1
      CHURNINTERVAL: -1 // negative mimir means unset -> falls back to constant
    },
    MAINNET_CONSTANTS
  );

  assert.equal(cfg.churnInterval, 43_200);
  assert.equal(cfg.churnRetryInterval, 720);
  assert.equal(cfg.keygenRetryInterval, 0);
  assert.equal(cfg.asgardSize, 20);
  assert.equal(cfg.desiredValidatorSet, 120);
  assert.equal(cfg.numberOfNewNodesPerChurn, 4);
  assert.equal(cfg.churnMigrateRounds, 2);
  assert.equal(cfg.fundMigrationInterval, 0);
  assert.equal(cfg.signingTransactionPeriod, 300);
  assert.equal(cfg.maxAbsentKeygenReporters, 1);
  assert.equal(cfg.pauseChurnOnSigningHalt, 0);
});

test('parseTssKeygenTxSearchResults decodes plain & base64 CometBFT events, merges durations, skips failed txs, and enforces minHeight', () => {
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const parsed = parseTssKeygenTxSearchResults({
    result: {
      txs: [
        // Older than minHeight -> excluded
        {
          hash: 'OLDHASH',
          height: '28766910',
          tx_result: {
            code: 0,
            events: [
              {
                type: 'tss_keygen_success',
                attributes: [
                  { key: 'pubkey', value: 'thorpub1oldvault' },
                  { key: 'height', value: '28766890' },
                  { key: 'members', value: 'thor1a,thor1b' }
                ]
              }
            ]
          }
        },
        // Failed tx (code != 0) -> excluded
        {
          hash: 'FAILCODE',
          height: '29080838',
          tx_result: {
            code: 5,
            events: [
              {
                type: 'tss_keygen_success',
                attributes: [
                  { key: 'pubkey', value: 'thorpub1reverted' },
                  { key: 'height', value: '29080830' }
                ]
              }
            ]
          }
        },
        // Plain UTF-8 CometBFT 0.38 success + tss_keygen duration
        {
          hash: 'abc123',
          height: '29080839',
          tx_result: {
            code: 0,
            events: [
              {
                type: 'tss_keygen_success',
                attributes: [
                  { key: 'pubkey', value: 'thorpub1qn9qqzvm8x' },
                  { key: 'height', value: '29080830' },
                  { key: 'members', value: 'thor1m1, thor1m2' }
                ]
              },
              {
                type: 'tss_keygen',
                attributes: [
                  { key: 'pubkey', value: 'thorpub1qn9qqzvm8x' },
                  { key: 'median_duration_ms', value: '48300' }
                ]
              }
            ]
          }
        },
        // Base64 CometBFT 0.34 failure + security chain mismatch
        {
          hash: 'def456',
          height: '29080860',
          tx_result: {
            code: 0,
            events: [
              {
                type: 'tss_keygen_failure',
                attributes: [
                  { key: b64('reason'), value: b64('fail to start keygen party') },
                  { key: b64('round'), value: b64('keygen3') },
                  { key: b64('is_unicast'), value: b64('true') },
                  { key: b64('height'), value: b64('29080830') },
                  { key: b64('blame'), value: b64('thor1bad1,thor1bad2') }
                ]
              },
              {
                type: 'security',
                attributes: [
                  { key: 'msg', value: 'init vault chain mismatch detected' }
                ]
              }
            ]
          }
        }
      ]
    }
  }, 28_766_911);

  assert.equal(parsed.successes.length, 1);
  assert.deepEqual(parsed.successes[0], {
    pub_key: 'thorpub1qn9qqzvm8x',
    height: 29_080_830,
    tx_height: 29_080_839,
    tx_id: 'ABC123',
    members: ['thor1m1', 'thor1m2'],
    median_duration_ms: 48_300
  });
  assert.equal(parsed.failures.length, 1);
  assert.deepEqual(parsed.failures[0], {
    height: 29_080_830,
    tx_height: 29_080_860,
    tx_id: 'DEF456',
    round: 'keygen3',
    reason: 'fail to start keygen party',
    is_unicast: true,
    blame: ['thor1bad1', 'thor1bad2']
  });
  assert.equal(parsed.chainMismatchDetected, true);
});

test('computeChurnAttemptCandidates treats leave_height as LeaveScore, enforces BFT maxAbleToLeave, and detects XMR monovaults', () => {
  const nodes = [
    makeNode(1, { forced_to_leave: true }),
    makeNode(2, { requested_to_leave: true }),
    makeNode(3, { requested_to_leave: false, leave_height: 486_192_637 }), // LeaveScore!
    makeNode(4),
    makeNode(5),
    makeNode(6), // 6 active -> floor(6*2/3)+1 = 5 -> maxAbleToLeave = 1!
    makeNode(7, { status: 'Ready', status_since: 29_080_830, total_bond: '90000000000000' }),
    makeNode(8, { status: 'Ready', status_since: 29_080_830, total_bond: '60000000000000' })
  ];
  const cfg = resolveChurnConfig(MAINNET_MIMIR, MAINNET_CONSTANTS);
  const candidates = computeChurnAttemptCandidates(nodes, cfg, [
    { status: 'ActiveVault', pub_key: 'thorpub1asgard1', chains: ['BTC', 'ETH'] },
    { status: 'ActiveVault', pub_key: 'thorpub1xmrmono', pub_key_frost: 'thorpub1frost', chains: ['THOR', 'XMR'] }
  ]);

  assert.equal(candidates.activeCount, 6);
  assert.equal(candidates.maxAbleToLeave, 1);
  assert.equal(candidates.toRemove, 1);
  assert.equal(candidates.leaving[0].reason, 'forced');
  assert.equal(candidates.enteringCount, 2);
  assert.equal(candidates.targetCount, 7);
  assert.equal(candidates.expectedRegularVaults, 1);
  assert.equal(candidates.expectedXmrVault, true);
  assert.equal(candidates.expectedVaults, 2);

  // Verify score reason when not BFT-capped
  const largeNodes = [
    ...Array.from({ length: 12 }, (_, i) => makeNode(i + 1)),
    makeNode(99, { requested_to_leave: false, leave_height: 486_192_637 })
  ];
  const largeCandidates = computeChurnAttemptCandidates(largeNodes, cfg, []);
  assert.equal(largeCandidates.leaving.length, 1);
  assert.equal(largeCandidates.leaving[0].reason, 'score');
  assert.equal(largeCandidates.leaving[0].leave_score, 486_192_637);
});

test('IDLE stage hides tracker cleanly and ignores deficit-bearing InactiveVaults', () => {
  const nodes = Array.from({ length: 10 }, (_, i) => makeNode(i + 1));
  const vaults = [
    { status: 'ActiveVault', pub_key: 'thorpub1active1', status_since: 28_766_910, chains: ['BTC', 'ETH'], coins: [] },
    // TRAP #3: Deficit-bearing InactiveVault returned by /vaults/asgard MUST NOT trigger MIGRATING!
    { status: 'InactiveVault', pub_key: 'thorpub1dead1', status_since: 28_000_000, deficit_count: 1, chains: ['BTC'], coins: [{ asset: 'BTC.BTC', amount: '50000' }] }
  ];

  // Normal idle before nextChurnHeight
  const idle = buildChurnTrackerModel({
    height: 28_800_000,
    asOf: '2026-12-13T12:00:00Z',
    network: SAMPLE_NETWORK,
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults,
    nodes,
    pools: SAMPLE_POOLS
  });
  assert.deepEqual(idle, {
    schema_version: 1,
    active: false,
    stage: 'IDLE',
    substage: null,
    height: 28_800_000,
    last_churn_height: 28_766_910,
    next_churn_height: 28_810_110,
    halt_churning: false,
    as_of: '2026-12-13T12:00:00.000Z'
  });

  // Overdue + HALTCHURNING with no in-flight keygen stays IDLE
  const haltedOverdue = buildChurnTrackerModel({
    height: 29_081_170,
    asOf: '2026-12-13T12:00:00Z',
    network: SAMPLE_NETWORK,
    mimir: { ...MAINNET_MIMIR, HALTCHURNING: 1 },
    constants: MAINNET_CONSTANTS,
    vaults,
    nodes,
    pools: SAMPLE_POOLS
  });
  assert.equal(haltedOverdue.active, false);
  assert.equal(haltedOverdue.stage, 'IDLE');
  assert.equal(haltedOverdue.halt_churning, true);
});

test('KEYGEN_SIGNING and live-mainnet-shaped 3/5 KEYGEN_RETRYING match protocol math verbatim', () => {
  // Reconstruct #143 live mainnet snapshot @ 29,081,170:
  // 95 Active (5 requested_to_leave + 1 leave_height score = 6 leaving), 7 Ready @ 29,080,830
  // Target = 95 - 6 + 7 = 96 -> ceil(96 / 20) = 5 vaults (3 finalized InitVaults: 19 + 19 + 20 = 58 members, 38 missing: 2 Ready + 36 Active)
  const activeNodes = Array.from({ length: 95 }, (_, i) => {
    if (i < 5) return makeNode(i + 1, { requested_to_leave: true });
    if (i === 5) return makeNode(i + 1, { requested_to_leave: false, leave_height: 486_192_637 });
    return makeNode(i + 1);
  });
  const readyNodes = Array.from({ length: 7 }, (_, i) => makeNode(200 + i, {
    status: 'Ready',
    status_since: 29_080_830
  }));
  const allNodes = [...activeNodes, ...readyNodes];
  const continuingActive = activeNodes.slice(6); // 89 continuing active

  // Assign 53 continuing active + 5 ready = 58 nodes across 3 finalized InitVaults (19, 19, 20)
  const v1Nodes = [...continuingActive.slice(0, 17), ...readyNodes.slice(0, 2)]; // 19
  const v2Nodes = [...continuingActive.slice(17, 34), ...readyNodes.slice(2, 4)]; // 19
  const v3Nodes = [...continuingActive.slice(34, 53), readyNodes[4]]; // 20

  const initVaults = [
    {
      pub_key: 'thorpub1addwnpepqn9qqzvm8x',
      status: 'InitVault',
      block_height: 29_080_839,
      membership: v1Nodes.map((n) => n.pub_key_set.secp256k1),
      chains: ['BTC', 'ETH', 'AVAX']
    },
    {
      pub_key: 'thorpub1addwnpepfeks0wkk20',
      status: 'InitVault',
      block_height: 29_080_840,
      membership: v2Nodes.map((n) => n.pub_key_set.secp256k1),
      chains: ['BTC', 'ETH', 'AVAX']
    },
    {
      pub_key: 'thorpub1addwnpep2aqsp8xs82',
      status: 'InitVault',
      block_height: 29_080_852,
      membership: v3Nodes.map((n) => n.pub_key_set.secp256k1),
      chains: ['BTC', 'ETH', 'AVAX']
    }
  ];

  const txSearch = parseTssKeygenTxSearchResults([
    {
      hash: 'TX1',
      height: '29080839',
      tx_result: {
        code: 0,
        events: [
          { type: 'tss_keygen_success', attributes: [{ key: 'pubkey', value: 'thorpub1addwnpepqn9qqzvm8x' }, { key: 'height', value: '29080830' }] },
          { type: 'tss_keygen', attributes: [{ key: 'pubkey', value: 'thorpub1addwnpepqn9qqzvm8x' }, { key: 'median_duration_ms', value: '48300' }] }
        ]
      }
    },
    {
      hash: 'TX2',
      height: '29080840',
      tx_result: {
        code: 0,
        events: [
          { type: 'tss_keygen_success', attributes: [{ key: 'pubkey', value: 'thorpub1addwnpepfeks0wkk20' }, { key: 'height', value: '29080830' }] },
          { type: 'tss_keygen', attributes: [{ key: 'pubkey', value: 'thorpub1addwnpepfeks0wkk20' }, { key: 'median_duration_ms', value: '50400' }] }
        ]
      }
    },
    {
      hash: 'TX3',
      height: '29080852',
      tx_result: {
        code: 0,
        events: [
          { type: 'tss_keygen_success', attributes: [{ key: 'pubkey', value: 'thorpub1addwnpep2aqsp8xs82' }, { key: 'height', value: '29080830' }] },
          { type: 'tss_keygen', attributes: [{ key: 'pubkey', value: 'thorpub1addwnpep2aqsp8xs82' }, { key: 'median_duration_ms', value: '124500' }] }
        ]
      }
    }
  ], 28_766_911);

  const activeVaults = Array.from({ length: 5 }, (_, i) => ({
    status: 'ActiveVault',
    pub_key: `thorpub1activevault${i + 1}`,
    status_since: 28_766_910,
    chains: ['BTC', 'ETH', 'AVAX'],
    coins: []
  }));

  // 1) Initial signing at block 29,080,860 (+30 blocks < 100 KeygenRetryInterval) -> KEYGEN_SIGNING
  const signing = buildChurnTrackerModel({
    height: 29_080_860,
    asOf: '2026-12-13T13:03:00Z',
    network: SAMPLE_NETWORK,
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: activeVaults,
    nodes: allNodes,
    pools: SAMPLE_POOLS,
    initVaults,
    txSearch
  });
  assert.equal(signing.active, true);
  assert.equal(signing.stage, 'KEYGEN');
  assert.equal(signing.substage, 'KEYGEN_SIGNING');
  assert.equal(signing.keygen.retry_round, 0);
  assert.equal(signing.keygen.next_keygen_retry_height, 29_080_930);

  // 2) Retrying at block 29,081,170 (+340 blocks) -> KEYGEN_RETRYING
  const retrying = buildChurnTrackerModel({
    height: 29_081_170,
    asOf: '2026-12-13T13:34:00Z',
    network: SAMPLE_NETWORK,
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: activeVaults,
    nodes: allNodes,
    pools: SAMPLE_POOLS,
    initVaults,
    txSearch
  });
  assert.equal(retrying.active, true);
  assert.equal(retrying.stage, 'KEYGEN');
  assert.equal(retrying.substage, 'KEYGEN_RETRYING');
  assert.equal(retrying.last_churn_height, 28_766_910);
  assert.equal(retrying.attempt_height, 29_080_830);
  assert.equal(retrying.elapsed_blocks, 340);
  assert.equal(retrying.validators.active_count, 95);
  assert.equal(retrying.validators.target_count, 96);
  assert.equal(retrying.validators.entering.length, 7);
  assert.equal(retrying.validators.entering.filter((n) => n.in_vault).length, 5);
  assert.equal(retrying.validators.leaving.length, 6);
  assert.equal(retrying.validators.leaving.find((n) => n.reason === 'score').leave_score, 486_192_637);

  assert.equal(retrying.keygen.keygen_height, 29_080_830);
  assert.equal(retrying.keygen.validity_blocks, 719);
  assert.equal(retrying.keygen.expiry_height, 29_081_549);
  assert.equal(retrying.keygen.blocks_until_expiry, 379);
  assert.equal(retrying.keygen.next_churn_retry_height, 29_081_550);
  assert.equal(retrying.keygen.retry_round, 3);
  assert.equal(retrying.keygen.next_keygen_retry_height, 29_081_230);
  assert.equal(retrying.keygen.blocks_until_keygen_retry, 60);
  assert.equal(retrying.keygen.expected_vaults, 5);
  assert.equal(retrying.keygen.expected_regular_vaults, 5);
  assert.equal(retrying.keygen.expected_xmr_vault, false);
  assert.equal(retrying.keygen.completed_vaults, 3);
  assert.equal(retrying.keygen.pending_vaults, 2);
  assert.equal(retrying.keygen.vaults.length, 5);
  assert.equal(retrying.keygen.vaults[0].median_duration_ms, 48_300);
  assert.equal(retrying.keygen.vaults[0].short_key, '.vm8x');
  assert.equal(retrying.keygen.vaults[3].status, 'Pending');
  assert.equal(retrying.keygen.missing_nodes.length, 38);
  assert.equal(retrying.keygen.missing_nodes.filter((n) => n.status === 'Ready').length, 2);
  assert.equal(retrying.keygen.missing_nodes.filter((n) => n.status === 'Active').length, 36);
  const missingSuffixes = retrying.keygen.missing_nodes.map((n) => n.short.replace(/^\./, '').toLowerCase());
  assert.deepEqual(missingSuffixes, [...missingSuffixes].sort((a, b) => a.localeCompare(b, 'en')));
  assert.equal(retrying.steps[0].status, 'warn');
});

test('KEYGEN_BLAMED shows blame details during retry cooldown and clears to IDLE when HALTCHURNING is active', () => {
  const nodes = [
    makeNode(1, { status: 'Active' }),
    makeNode(2, { status: 'Standby' })
  ];
  const txSearch = {
    successes: [],
    failures: [{
      height: 29_080_830,
      tx_height: 29_080_880,
      tx_id: 'BLAME1',
      round: 'keygen2',
      reason: 'failed to sign blame round',
      is_unicast: true,
      blame: [nodes[0].node_address, nodes[1].node_address]
    }],
    durationsByPubKey: {},
    chainMismatchDetected: false
  };
  const baseInput = {
    height: 29_081_000,
    asOf: '2026-12-13T13:10:00Z',
    network: SAMPLE_NETWORK,
    constants: MAINNET_CONSTANTS,
    vaults: [{ status: 'ActiveVault', pub_key: 'thorpub1a', status_since: 28_766_910, chains: ['BTC'], coins: [] }],
    nodes,
    pools: SAMPLE_POOLS,
    txSearch
  };

  const blamed = buildChurnTrackerModel({ ...baseInput, mimir: MAINNET_MIMIR });
  assert.equal(blamed.active, true);
  assert.equal(blamed.stage, 'KEYGEN');
  assert.equal(blamed.substage, 'KEYGEN_BLAMED');
  assert.equal(blamed.steps[0].status, 'err');
  assert.equal(blamed.steps[0].summary, 'Blamed · 0/1 vault');
  assert.equal(blamed.keygen.failures.length, 1);
  assert.equal(blamed.keygen.failures[0].height, 29_080_830);
  assert.equal(blamed.keygen.failures[0].tx_height, 29_080_880);
  assert.deepEqual(blamed.keygen.failures[0].blamed_nodes.map((n) => n.status), ['Active', 'Standby']);
  assert.equal(blamed.keygen.vaults.length, 1);
  assert.equal(blamed.keygen.vaults[0].status, 'Pending');
  assert.equal(blamed.keygen.vaults[0].block_height, 29_080_880);
  assert.equal(blamed.keygen.vaults[0].failure?.tx_id, 'BLAME1');
  assert.equal(blamed.keygen.vaults[0].failure?.reason, 'failed to sign blame round');

  // With HALTCHURNING active and no Ready nodes or live InitVaults, blame cooldown does NOT stick open.
  const halted = buildChurnTrackerModel({
    ...baseInput,
    mimir: { ...MAINNET_MIMIR, HALTCHURNING: 1 }
  });
  assert.equal(halted.active, false);
  assert.equal(halted.stage, 'IDLE');
});

test('INIT_CHAIN_MISMATCH warns when regular InitVaults disagree on chains, while XMR monovaults stay independent', () => {
  const nodes = Array.from({ length: 25 }, (_, i) => makeNode(i + 1));
  const ready = makeNode(99, { status: 'Ready', status_since: 29_080_830 });

  const mismatch = buildChurnTrackerModel({
    height: 29_080_860,
    network: SAMPLE_NETWORK,
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [{ status: 'ActiveVault', pub_key: 'thorpub1a', status_since: 28_766_910, chains: ['BTC', 'ETH'], coins: [] }],
    nodes: [...nodes, ready],
    initVaults: [
      { pub_key: 'thorpub1init1', status: 'InitVault', block_height: 29_080_839, keygen_height: 29_080_830, chains: ['BTC', 'ETH'], membership: [] },
      { pub_key: 'thorpub1init2', status: 'InitVault', block_height: 29_080_840, keygen_height: 29_080_830, chains: ['BTC', 'ETH', 'AVAX'], membership: [] }
    ]
  });
  assert.equal(mismatch.keygen.chain_mismatch_warning, true);
  assert.ok(mismatch.warnings.some((w) => /chain sets differ/i.test(w)));

  // Regular Asgard + XMR Monovault have different chain sets by design -> NO mismatch warning,
  // AND XMR Monovault enforces >= 6-min validity window when ChurnRetryInterval is smaller (e.g. 20 blocks).
  const xmr = buildChurnTrackerModel({
    height: 29_080_870, // +40 blocks (> 20 ChurnRetryInterval, < 60 XMR 6-min window!)
    network: SAMPLE_NETWORK,
    mimir: { ...MAINNET_MIMIR, CHURNRETRYINTERVAL: 20 },
    constants: MAINNET_CONSTANTS,
    vaults: [
      { status: 'ActiveVault', pub_key: 'thorpub1a', status_since: 28_766_910, chains: ['BTC', 'ETH'], coins: [] },
      { status: 'ActiveVault', pub_key: 'thorpub1xmr', pub_key_frost: 'thorpub1frost0', status_since: 28_766_910, chains: ['THOR', 'XMR'], coins: [] }
    ],
    nodes: [...nodes, ready],
    initVaults: [
      { pub_key: 'thorpub1init1', status: 'InitVault', block_height: 29_080_839, keygen_height: 29_080_830, chains: ['BTC', 'ETH'], membership: [] },
      { pub_key: 'thorpub1initxmr', pub_key_frost: 'thorpub1frost1', status: 'InitVault', block_height: 29_080_845, keygen_height: 29_080_830, chains: ['THOR', 'XMR'], membership: [] }
    ]
  });
  assert.equal(xmr.active, true);
  assert.equal(xmr.keygen.expected_xmr_vault, true);
  assert.equal(xmr.keygen.validity_blocks, 59); // ceil(360/6) - 1 = 59
  assert.equal(xmr.keygen.chain_mismatch_warning, false);
  assert.equal(xmr.keygen.vaults.some((v) => v.family === 'xmr' && v.status === 'InitVault'), true);
});

test('ORPHANED_INIT_VAULT past validity window (keygenHeight + ChurnRetryInterval) returns IDLE', () => {
  const nodes = Array.from({ length: 10 }, (_, i) => makeNode(i + 1));
  const model = buildChurnTrackerModel({
    height: 29_081_550, // exactly keygenHeight (29,080,830) + ChurnRetryInterval (720)
    network: SAMPLE_NETWORK,
    mimir: { ...MAINNET_MIMIR, HALTCHURNING: 1 },
    constants: MAINNET_CONSTANTS,
    vaults: [{ status: 'ActiveVault', pub_key: 'thorpub1a', status_since: 28_766_910, chains: ['BTC'], coins: [] }],
    nodes,
    initVaults: [
      { pub_key: 'thorpub1orphan', status: 'InitVault', block_height: 29_080_839, keygen_height: 29_080_830, chains: ['BTC'], membership: [] }
    ]
  });
  assert.equal(model.active, false);
  assert.equal(model.stage, 'IDLE');
});

test('MIGRATING computes rounds, active_share vs origin_vaults progress (clamped < 100%), gas hold, gas sweep, dust cleanup, paused, and signing halts', () => {
  const rotationHeight = 29_081_000;
  const nodes = [
    makeNode(1, { status: 'Active', status_since: rotationHeight, active_block_height: rotationHeight }),
    makeNode(2, { status: 'Active', status_since: 28_766_910, active_block_height: 28_700_000 }),
    makeNode(3, { status: 'Standby', status_since: rotationHeight, requested_to_leave: true })
  ];
  const activeVaults = [
    {
      status: 'ActiveVault',
      pub_key: 'thorpub1new1',
      status_since: rotationHeight,
      chains: ['BTC', 'ETH'],
      coins: [
        { asset: 'BTC.BTC', amount: '500000000' }, // 5 BTC = $500k
        { asset: 'ETH.ETH', amount: '10000000000' }, // 100 ETH = $300k
        { asset: 'ETH.USDC-0XA0B8', amount: '10000000000000' } // $100k
      ]
    }
  ];
  const retiringVaults = [
    {
      status: 'RetiringVault',
      pub_key: 'thorpub1ret1',
      status_since: rotationHeight,
      chains: ['BTC', 'ETH'],
      pending_tx_block_heights: [rotationHeight],
      coins: [
        { asset: 'BTC.BTC', amount: '500000000' }, // 5 BTC = $500k
        { asset: 'ETH.ETH', amount: '10000000000' }, // 100 ETH = $300k
        { asset: 'ETH.USDC-0XA0B8', amount: '10000000000000' } // $100k
      ]
    }
  ];
  const outboundQueue = [
    { chain: 'BTC', memo: `MIGRATE:${rotationHeight}`, vault_pub_key: 'thorpub1ret1', height: rotationHeight },
    { chain: 'ETH', memo: 'SWAP:BTC.BTC:bc1...', vault_pub_key: 'thorpub1new1', height: rotationHeight } // non-MIGRATE ignored!
  ];

  // 1) Round 1 (active_share fallback: $900k active / $1.8M total = 50.0%)
  const round1 = buildChurnTrackerModel({
    height: rotationHeight + 100,
    asOf: '2026-12-13T14:00:00Z',
    network: { ...SAMPLE_NETWORK, vaults_migrating: true },
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [...activeVaults, ...retiringVaults],
    nodes,
    pools: SAMPLE_POOLS,
    outboundQueue
  });
  assert.equal(round1.active, true);
  assert.equal(round1.stage, 'MIGRATING');
  assert.equal(round1.substage, 'MIGRATING_ROUNDS');
  assert.equal(round1.migration.current_round, 1);
  assert.equal(round1.migration.configured_rounds, 2);
  assert.equal(round1.migration.next_round_height, rotationHeight + 720);
  assert.equal(round1.migration.blocks_until_next_round, 620);
  assert.equal(round1.migration.progress_basis, 'active_share');
  assert.equal(round1.migration.progress_pct, 50);
  assert.equal(round1.migration.pending_migrate_count, 1);
  assert.equal(round1.validators.entering.length, 1);
  assert.equal(round1.validators.leaving.length, 1);
  assert.equal(round1.steps[0].summary, '1 vault active');
  assert.equal(round1.steps[1].status, 'done');

  // 2) Exact origin_vaults basis (retiring started with 10 BTC = $1M, now 5 BTC = $500k; plus ETH origin $800k -> $400k)
  // Also test clamp < 100%: retiring holds tiny non-zero remainder while active holds huge amount
  const withOrigin = buildChurnTrackerModel({
    height: rotationHeight + 100,
    network: { ...SAMPLE_NETWORK, vaults_migrating: true },
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [
      ...activeVaults,
      {
        ...retiringVaults[0],
        coins: [{ asset: 'BTC.BTC', amount: '100' }] // tiny 0.000001 BTC remainder
      }
    ],
    nodes,
    pools: SAMPLE_POOLS,
    originVaults: {
      [`thorpub1ret1:${rotationHeight}`]: {
        pub_key: 'thorpub1ret1',
        status_since: rotationHeight,
        coins: [{ asset: 'BTC.BTC', amount: '1000000000' }] // 10 BTC
      }
    }
  });
  assert.equal(withOrigin.migration.progress_basis, 'origin_vaults');
  assert.equal(withOrigin.migration.progress_pct, 99.9); // clamped strictly < 100% while coins remain!
  assert.equal(withOrigin.migration.retiring_vaults[0].progress_pct, 99.9);
  assert.equal(withOrigin.migration.retiring_vaults[0].origin_value_usd, 1_000_000);
  assert.equal(withOrigin.migration.retiring_vaults[0].sub_dust_only, true);
  assert.equal(withOrigin.substage, 'MIGRATING_DUST_CLEANUP');

  // 3) Round 2 (nth === configuredRounds) with ETH holding ETH.ETH + ETH.USDC -> MIGRATING_GAS_HOLD
  const gasHold = buildChurnTrackerModel({
    height: rotationHeight + 750, // elapsed 750 -> round 2 of 2
    network: { ...SAMPLE_NETWORK, vaults_migrating: true },
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [...activeVaults, ...retiringVaults],
    nodes,
    pools: SAMPLE_POOLS
  });
  assert.equal(gasHold.substage, 'MIGRATING_GAS_HOLD');
  assert.deepEqual(gasHold.migration.retiring_vaults[0].gas_hold_chains, ['ETH']);
  assert.equal(gasHold.migration.chains.find((c) => c.chain === 'ETH').gas_hold, true);
  assert.equal(gasHold.migration.chains.find((c) => c.chain === 'BTC').gas_hold, false);

  // 4) Round 3 (nth === configuredRounds + 1) -> MIGRATING_GAS_SWEEP
  const gasSweep = buildChurnTrackerModel({
    height: rotationHeight + 1_500, // elapsed 1500 -> round 3
    network: { ...SAMPLE_NETWORK, vaults_migrating: true },
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [...activeVaults, ...retiringVaults],
    nodes,
    pools: SAMPLE_POOLS
  });
  assert.equal(gasSweep.substage, 'MIGRATING_GAS_SWEEP');

  // 5) Round 4 (nth > configuredRounds + 1) -> MIGRATING_DUST_CLEANUP + stalled for non-dust
  const dustCleanup = buildChurnTrackerModel({
    height: rotationHeight + 2_200, // elapsed 2200 -> round 4
    network: { ...SAMPLE_NETWORK, vaults_migrating: true },
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [...activeVaults, ...retiringVaults],
    nodes,
    pools: SAMPLE_POOLS
  });
  assert.equal(dustCleanup.substage, 'MIGRATING_DUST_CLEANUP');
  assert.equal(dustCleanup.migration.chains.find((c) => c.chain === 'BTC').stalled, true);

  // 6) FUNDMIGRATIONINTERVAL = 0 -> MIGRATING_PAUSED
  const paused = buildChurnTrackerModel({
    height: rotationHeight + 50,
    network: { ...SAMPLE_NETWORK, vaults_migrating: true },
    mimir: { ...MAINNET_MIMIR, FUNDMIGRATIONINTERVAL: 0 },
    constants: MAINNET_CONSTANTS,
    vaults: [...activeVaults, ...retiringVaults],
    nodes,
    pools: SAMPLE_POOLS
  });
  assert.equal(paused.substage, 'MIGRATING_PAUSED');
  assert.equal(paused.migration.next_round_height, null);
  assert.equal(paused.steps[2].status, 'err');

  // 7) Signing halt on retiring chain + overdue MIGRATE outbound past SigningTransactionPeriod
  // Also verify vault-wide pending_tx_block_heights from a halted chain (ETH) does NOT falsely
  // mark unrelated chains (e.g. DOGE with 0 pending migrates) as stalled.
  const retiringWithExtraChain = [{
    ...retiringVaults[0],
    chains: ['BTC', 'ETH', 'DOGE'],
    coins: [
      ...retiringVaults[0].coins,
      { asset: 'DOGE.DOGE', amount: '50000000000' }
    ],
    pending_tx_block_heights: [rotationHeight] // vault-wide height > 300 blocks old from ETH halt
  }];
  const signingHalt = buildChurnTrackerModel({
    height: rotationHeight + 350, // > 300 SigningTransactionPeriod
    network: { ...SAMPLE_NETWORK, vaults_migrating: true },
    mimir: { ...MAINNET_MIMIR, HALTSIGNINGETH: 1 },
    constants: MAINNET_CONSTANTS,
    vaults: [...activeVaults, ...retiringWithExtraChain],
    nodes,
    pools: SAMPLE_POOLS,
    outboundQueue
  });
  assert.deepEqual(signingHalt.signing_halted_chains, ['ETH']);
  const ethRow = signingHalt.migration.chains.find((c) => c.chain === 'ETH');
  const btcRow = signingHalt.migration.chains.find((c) => c.chain === 'BTC');
  const dogeRow = signingHalt.migration.chains.find((c) => c.chain === 'DOGE');
  assert.equal(ethRow.signing_halted, true);
  assert.equal(ethRow.stalled, true);
  assert.match(ethRow.stall_reason, /signing is halted on ETH/i);
  assert.equal(btcRow.stalled, true); // overdue migrate >= 300 blocks
  assert.equal(btcRow.oldest_migrate_age_blocks, 350);
  assert.match(btcRow.stall_reason, /1 MIGRATE outbound queued 350 blks/i);
  assert.equal(dogeRow.stalled, false); // NOT contaminated by vault-wide pending_tx_block_heights!
  assert.equal(dogeRow.stall_reason, '');
  assert.equal(signingHalt.steps[2].status, 'err');
  assert.ok(signingHalt.warnings.some((w) => /ETH/.test(w)));
});

test('applyChurnTrackerHeadOverlay advances KEYGEN and MIGRATING countdowns smoothly and ignores regressing heights', () => {
  const nodes = [
    ...Array.from({ length: 10 }, (_, i) => makeNode(i + 1)),
    makeNode(11, { status: 'Ready', status_since: 29_080_830 })
  ];
  const signing = buildChurnTrackerModel({
    height: 29_080_920,
    asOf: '2026-12-13T13:09:00Z',
    network: SAMPLE_NETWORK,
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [{ status: 'ActiveVault', pub_key: 'thorpub1a', status_since: 28_766_910, chains: ['BTC'], coins: [] }],
    nodes
  });
  assert.equal(signing.substage, 'KEYGEN_SIGNING');

  // Regressing head is ignored (returns exact same reference)
  assert.strictEqual(
    applyChurnTrackerHeadOverlay(signing, { height: 29_080_910, time_ms: Date.parse('2026-12-13T13:08:00Z') }),
    signing
  );

  // Advancing past +100 blocks flips KEYGEN_SIGNING -> KEYGEN_RETRYING and updates countdowns
  const headTimeMs = Date.parse('2026-12-13T13:10:30Z');
  const overlaidKeygen = applyChurnTrackerHeadOverlay(
    signing,
    { height: 29_080_935, time_ms: headTimeMs },
    headTimeMs
  );
  assert.equal(overlaidKeygen.height, 29_080_935);
  assert.equal(overlaidKeygen.elapsed_blocks, 105);
  assert.equal(overlaidKeygen.substage, 'KEYGEN_RETRYING');
  assert.equal(overlaidKeygen.keygen.retry_round, 1);
  assert.equal(overlaidKeygen.keygen.next_keygen_retry_height, 29_081_030);
  assert.equal(overlaidKeygen.keygen.blocks_until_keygen_retry, 95);
  assert.equal(overlaidKeygen.keygen.blocks_until_expiry, 29_081_549 - 29_080_935);
  assert.equal(overlaidKeygen.keygen.keygen_retry_eta_ms, headTimeMs + (95 * 6_000));

  // Migration head overlay advances round tick
  const mig = buildChurnTrackerModel({
    height: 29_081_700,
    asOf: '2026-12-13T14:00:00Z',
    network: { ...SAMPLE_NETWORK, vaults_migrating: true },
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [
      { status: 'ActiveVault', pub_key: 'thorpub1new', status_since: 29_081_000, chains: ['BTC'], coins: [{ asset: 'BTC.BTC', amount: '500000000' }] },
      { status: 'RetiringVault', pub_key: 'thorpub1ret', status_since: 29_081_000, chains: ['BTC'], coins: [{ asset: 'BTC.BTC', amount: '500000000' }] }
    ],
    nodes: [makeNode(1)],
    pools: SAMPLE_POOLS
  });
  assert.equal(mig.migration.current_round, 1);
  const overlaidMig = applyChurnTrackerHeadOverlay(
    mig,
    { height: 29_082_450, time_ms: headTimeMs + 600_000 },
    headTimeMs + 600_000
  );
  assert.equal(overlaidMig.migration.current_round, 3); // elapsed 1450 -> round 3 (gas sweep!)
  assert.equal(overlaidMig.substage, 'MIGRATING_GAS_SWEEP');
  assert.equal(overlaidMig.migration.next_round_height, 29_081_000 + (3 * 720));
});

function encodeVarint(val) {
  let n = BigInt(val);
  const out = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Buffer.from(out);
}
function pbVarint(field, val) {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(val)]);
}
function pbBytes(field, buf) {
  const payload = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf;
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(payload.length), payload]);
}

test('KeygenBlock abci_query & MsgTssPool protobuf decoders drive per-vault rosters, live vote quorum, and R0..R6 retry phases', () => {
  // Exact ThorNode HasSuperMajority thresholds
  assert.equal(hasSuperMajorityCount(18), 12);
  assert.equal(hasSuperMajorityCount(19), 13);
  assert.equal(hasSuperMajorityCount(20), 14);
  assert.equal(hasSuperMajorityCount(95), 64);

  // Keygen store key encoding
  assert.equal(encodeKeygenStoreKeyHex(29_081_550), Buffer.from('keygen//29081550', 'utf8').toString('hex'));

  // Build 38 realistic nodes (36 active + 2 ready) across 2 Asgard vaults (19 each) + disabled XMR monovault
  const active = Array.from({ length: 36 }, (_, i) => makeNode(i + 1, {
    version: i >= 30 ? '3.22.0' : '3.22.2',
    preflight_status: { status: i >= 30 ? 'Standby' : 'Ready', reason: i >= 30 ? 'old version' : 'OK' }
  }));
  const ready = [
    makeNode(91, { status: 'Ready', status_since: 29_081_550, version: '3.22.2', preflight_status: { status: 'Ready' } }),
    makeNode(92, { status: 'Ready', status_since: 29_081_550, version: '3.22.2', preflight_status: { status: 'Ready' } })
  ];
  const allNodes = [...active, ...ready];
  const vault1Members = [...active.slice(0, 18), ready[0]]; // 19 members (all v3.22.2)
  const vault2Members = [...active.slice(18, 36), ready[1]]; // 19 members (6 on v3.22.0 + 1 ready)

  // Encode real types.KeygenBlock protobuf bytes
  const kg1Bytes = Buffer.concat([
    pbBytes(1, 'dab8da7ebe18f35071fd963c174e2fd53f4b5c7a487024cc1810a2b1bacd30ae'),
    pbVarint(2, 1),
    ...vault1Members.map((n) => pbBytes(3, n.pub_key_set.secp256k1))
  ]);
  const kg2Bytes = Buffer.concat([
    pbBytes(1, '03e6102e8475a6b7c8d9e0f102132435465768798a9bacbdcedfe0f112233445'),
    pbVarint(2, 1),
    ...vault2Members.map((n) => pbBytes(3, n.pub_key_set.secp256k1))
  ]);
  const xmrKgBytes = Buffer.concat([
    pbBytes(1, 'ecdaa44fa49911223344556677889900aabbccddeeff00112233445566778899'),
    pbVarint(2, 2),
    ...allNodes.map((n) => pbBytes(3, n.pub_key_set.secp256k1))
  ]);
  const keygenBlockBytes = Buffer.concat([
    pbVarint(1, 29_081_550),
    pbBytes(4, kg1Bytes),
    pbBytes(4, kg2Bytes),
    pbBytes(4, xmrKgBytes)
  ]);

  const decodedKb = decodeKeygenBlockAbciResponse({
    result: { response: { code: 0, value: keygenBlockBytes.toString('base64') } }
  });
  assert.equal(decodedKb?.height, 29_081_550);
  assert.equal(decodedKb?.keygens.length, 3);
  assert.equal(decodedKb?.keygens[0].family, 'asgard');
  assert.equal(decodedKb?.keygens[2].family, 'xmr');

  // Encode real Cosmos Tx -> TxBody -> Any(/types.MsgTssPool) bytes:
  // - 5 partial success votes for vault 1 (pending, below 13/19 quorum)
  // - 4 pre-consensus blame votes for vault 2 (naming ready[1])
  // - 1 failed tx (code: 5) that must be ignored
  const makeMsgTssPoolTx = ({ id, poolPubKey, members, height, chains, keygenTimeMs, blames = [], sender, txHeight, hash, code = 0 }) => {
    const msgBytes = Buffer.concat([
      pbBytes(1, id),
      ...(poolPubKey ? [pbBytes(2, poolPubKey)] : []),
      pbVarint(3, 1),
      ...members.map((n) => pbBytes(4, n.pub_key_set.secp256k1)),
      pbVarint(5, height),
      ...blames.map((b) => pbBytes(6, Buffer.concat([
        pbBytes(1, b.reason),
        ...(b.isUnicast ? [pbVarint(2, 1)] : []),
        ...b.pubkeys.map((pk) => pbBytes(3, pbBytes(1, pk))),
        ...(b.round ? [pbBytes(4, b.round)] : [])
      ]))),
      ...chains.map((c) => pbBytes(7, c)),
      pbVarint(9, keygenTimeMs)
    ]);
    const anyBytes = Buffer.concat([pbBytes(1, '/types.MsgTssPool'), pbBytes(2, msgBytes)]);
    const bodyBytes = pbBytes(1, anyBytes);
    const txBytes = pbBytes(1, bodyBytes);
    return {
      hash,
      height: String(txHeight),
      tx: txBytes.toString('base64'),
      tx_result: {
        code,
        events: [{
          type: 'message',
          attributes: [
            { key: 'action', value: '/types.MsgTssPool' },
            { key: 'sender', value: sender }
          ]
        }]
      }
    };
  };

  const tssPoolTxs = [
    ...vault1Members.slice(0, 5).map((member, idx) => makeMsgTssPoolTx({
      id: 'voter_v1_ok',
      poolPubKey: 'thorpub1cand0000000000000000000000000000000000000000000000k9p2',
      members: vault1Members,
      height: 29_081_550,
      chains: ['BTC', 'ETH', 'THOR'],
      keygenTimeMs: 39_000 + idx * 500,
      sender: member.node_address,
      txHeight: 29_081_556,
      hash: `V1TX${idx}`
    })),
    ...vault2Members.slice(0, 4).map((member, idx) => makeMsgTssPoolTx({
      id: 'voter_v2_blame',
      poolPubKey: '',
      members: vault2Members,
      height: 29_081_550,
      chains: ['BTC', 'ETH', 'THOR'],
      keygenTimeMs: 41_000,
      blames: [{ reason: 'signers fail to sync before keygen/keysign', round: '', pubkeys: [ready[1].pub_key_set.secp256k1] }],
      sender: member.node_address,
      txHeight: 29_081_557,
      hash: `V2BLAME${idx}`
    })),
    makeMsgTssPoolTx({
      id: 'voter_v1_ok',
      poolPubKey: 'thorpub1cand0000000000000000000000000000000000000000000000k9p2',
      members: vault1Members,
      height: 29_081_550,
      chains: ['BTC'],
      keygenTimeMs: 10_000,
      sender: vault1Members[6].node_address,
      txHeight: 29_081_556,
      hash: 'FAILEDTX',
      code: 5
    })
  ];

  const parsedVotes = parseMsgTssPoolTxSearchResults(tssPoolTxs, 29_081_550);
  assert.equal(parsedVotes.length, 9);

  // Build model at +104 blocks (R1 ceremony window!) with ENABLEMONOVAULTKEYGEN unset -> disabled XMR excluded
  const model = buildChurnTrackerModel({
    height: 29_081_654,
    asOf: '2026-12-13T14:20:00Z',
    network: SAMPLE_NETWORK,
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [{ status: 'ActiveVault', pub_key: 'thorpub1a', status_since: 28_766_910, chains: ['BTC', 'ETH'], coins: [] }],
    nodes: allNodes,
    pools: SAMPLE_POOLS,
    keygenBlock: { result: { response: { code: 0, value: keygenBlockBytes.toString('base64') } } },
    tssPoolTxs
  });

  assert.equal(model.stage, 'KEYGEN');
  assert.equal(model.keygen.has_keygen_block, true);
  assert.equal(model.keygen.has_tss_pool_votes, true);
  assert.equal(model.keygen.expected_vaults, 2); // disabled XMR filtered out
  assert.equal(model.keygen.majority_active_version, '3.22.2');
  assert.equal(model.keygen.max_retry_rounds, 6);
  assert.equal(model.keygen.retry_round, 1);
  assert.equal(model.keygen.blocks_since_retry_start, 4);
  assert.equal(model.keygen.in_ceremony_window, true);
  assert.equal(model.keygen.final_retry_height, 29_082_150);
  assert.equal(model.keygen.is_final_retry_round, false);

  const v1 = model.keygen.vaults.find((v) => v.keygen_short_id === 'dab8da');
  const v2 = model.keygen.vaults.find((v) => v.keygen_short_id === '03e610');
  assert.ok(v1 && v2);
  assert.equal(v1.member_count, 19);
  assert.equal(v1.votes.quorum_needed, 13);
  assert.equal(v1.votes.success_votes, 5);
  assert.equal(v1.votes.success_candidate_short, '.k9p2');
  assert.equal(v1.ready_count, 1);
  assert.equal(v1.outdated_version_count, 0);
  // Members are sorted alphabetically by last 4 chars
  const v1Suffixes = v1.members.map((m) => m.short.replace(/^\./, '').toLowerCase());
  assert.deepEqual(v1Suffixes, [...v1Suffixes].sort((a, b) => a.localeCompare(b, 'en')));

  assert.equal(v2.member_count, 19);
  assert.equal(v2.outdated_version_count, 6);
  assert.equal(v2.votes.blame_votes, 4);
  assert.equal(v2.votes.leading_blame.reached_consensus, false);
  assert.equal(v2.votes.leading_blame.blamed_nodes[0].address, ready[1].node_address);
  assert.equal(model.keygen.pre_consensus_blames.length, 1);

  // At final retry R6 (+608 blocks), next_keygen_retry_height is null (matches Bifrost prepareKeygenRetry)
  const atFinalRetry = applyChurnTrackerHeadOverlay(model, { height: 29_082_158, time_ms: Date.parse('2026-12-13T15:10:00Z') });
  assert.equal(atFinalRetry.keygen.retry_round, 6);
  assert.equal(atFinalRetry.keygen.is_final_retry_round, true);
  assert.equal(atFinalRetry.keygen.next_keygen_retry_height, null);
  assert.equal(atFinalRetry.keygen.blocks_until_keygen_retry, null);
});

test('MIGRATING decodes txout//{height} pending batches, maps active vault-to-vault migrates, and ticks prune countdowns', () => {
  assert.equal(encodeTxOutStoreKeyHex(29_082_384), Buffer.from('txout//29082384', 'utf8').toString('hex'));

  // Encode types.TxOut with:
  // - 1 observed MIGRATE on BTC
  // - 2 unobserved MIGRATEs on ETH
  // - 1 unobserved MIGRATE on DOGE
  // - 1 non-MIGRATE OUT tx (ignored)
  const makeTxOutItem = ({ chain, memo, outHash = '' }) => Buffer.concat([
    pbBytes(1, chain),
    pbBytes(5, memo),
    ...(outHash ? [pbBytes(9, outHash)] : [])
  ]);
  const txOutBytes = Buffer.concat([
    pbVarint(1, 29_082_384),
    pbBytes(2, makeTxOutItem({ chain: 'BTC', memo: 'MIGRATE:29082384', outHash: 'ABCD1234' })),
    pbBytes(2, makeTxOutItem({ chain: 'ETH', memo: 'MIGRATE:29082384' })),
    pbBytes(2, makeTxOutItem({ chain: 'ETH', memo: 'MIGRATE:29082384' })),
    pbBytes(2, makeTxOutItem({ chain: 'DOGE', memo: 'MIGRATE:29082384' })),
    pbBytes(2, makeTxOutItem({ chain: 'ETH', memo: 'OUT:USERHASH' }))
  ]);

  const decoded = decodeTxOutAbciResponse({
    result: { response: { code: 0, value: txOutBytes.toString('base64') } }
  });
  assert.equal(decoded?.height, 29_082_384);
  assert.equal(decoded?.total_migrates, 4);
  assert.equal(decoded?.observed_migrates, 1);
  assert.equal(decoded?.unobserved_migrates, 3);
  assert.deepEqual(decoded?.by_chain, [
    { chain: 'ETH', count: 2 },
    { chain: 'DOGE', count: 1 }
  ]);

  const model = buildChurnTrackerModel({
    height: 29_084_348,
    asOf: '2026-12-13T18:50:00Z',
    network: { ...SAMPLE_NETWORK, vaults_migrating: true },
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [
      {
        status: 'ActiveVault',
        pub_key: 'thorpub1new000000000000000000000000000000000000000000000000xs82',
        status_since: 29_081_664,
        chains: ['BTC', 'ETH', 'DOGE'],
        addresses: [{ chain: 'BTC', address: 'bc1qactivevault' }],
        coins: [{ asset: 'BTC.BTC', amount: '500000000' }]
      },
      {
        status: 'RetiringVault',
        pub_key: 'thorpub1ret000000000000000000000000000000000000000000000000fugl',
        status_since: 29_081_664,
        chains: ['BTC', 'ETH', 'DOGE'],
        pending_tx_block_heights: [29_082_384, 29_082_384, 29_082_384],
        coins: [
          { asset: 'ETH.ETH', amount: '1000000000' },
          { asset: 'DOGE.DOGE', amount: '1000000000000' },
          { asset: 'BTC.BTC', amount: '100000000' }
        ]
      }
    ],
    nodes: [makeNode(1)],
    pools: SAMPLE_POOLS,
    outboundQueue: [
      {
        chain: 'BTC',
        to_address: 'bc1qactivevault',
        vault_pub_key: 'thorpub1ret000000000000000000000000000000000000000000000000fugl',
        coin: { asset: 'BTC.BTC', amount: '100000000' },
        memo: 'MIGRATE:29084300',
        height: 29_084_300
      }
    ],
    pendingTxOuts: {
      29_082_384: decoded
    }
  });

  assert.equal(model.stage, 'MIGRATING');
  assert.equal(model.migration.stale_prune_blocks, 3000);
  assert.equal(model.migration.stale_pending_count, 3);
  assert.equal(model.migration.active_migrates.length, 1);
  assert.equal(model.migration.active_migrates[0].from_vault, '.fugl');
  assert.equal(model.migration.active_migrates[0].to_vault, '.xs82');
  assert.equal(model.migration.active_migrates[0].age_blocks, 48);
  assert.equal(model.migration.active_migrates[0].overdue, false);

  assert.equal(model.migration.pending_batches.length, 1);
  const batch = model.migration.pending_batches[0];
  assert.equal(batch.height, 29_082_384);
  assert.equal(batch.round, 2);
  assert.equal(batch.pending_count, 3);
  assert.equal(batch.past_signing_window, true);
  assert.equal(batch.prune_height, 29_085_384);
  assert.equal(batch.blocks_until_prune, 1036);
  assert.equal(batch.observed_migrates, 1);
  assert.equal(batch.total_migrates, 4);
  assert.deepEqual(batch.by_chain, [
    { chain: 'ETH', count: 2 },
    { chain: 'DOGE', count: 1 }
  ]);

  const ethChain = model.migration.chains.find((c) => c.chain === 'ETH');
  assert.equal(ethChain?.held_migrate_count, 2);
  assert.equal(ethChain?.held_prune_height, 29_085_384);
  assert.match(ethChain?.stall_reason || '', /2 unobserved R2 migrates.*29085384/);

  // Head overlay ticks prune countdown and active migrate age smoothly.
  const overlaid = applyChurnTrackerHeadOverlay(
    model,
    { height: 29_084_648, time_ms: Date.parse('2026-12-13T19:20:00Z') }
  );
  assert.equal(overlaid.migration.pending_batches[0].blocks_until_prune, 736);
  assert.equal(overlaid.migration.active_migrates[0].age_blocks, 348);
  assert.equal(overlaid.migration.active_migrates[0].overdue, true);
});

test('decodeObservedTxInAbciResponse and decodeTxOutAbciResponse extract real MIGRATE out_hashes and updated_vault credit state', () => {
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

  const btcTxId = '5CAF9E2BC2AE39BDC3DC7FDE13040B74935DEBCB5D540B9508EA8ADA86472DC5';
  const blankTxId = '0'.repeat(64);
  assert.equal(
    Buffer.from(encodeObservedTxInStoreKeyHex(btcTxId), 'hex').toString('utf8'),
    `observed_tx_in//${btcTxId}`
  );
  assert.equal(encodeObservedTxInStoreKeyHex(blankTxId), '');

  // Empty ABCI value -> tx not observed inbound yet (unconfirmed in L1 mempool)
  const missing = decodeObservedTxInAbciResponse({ result: { response: { code: 0, value: null } } });
  assert.deepEqual(missing, {
    tx_id: '',
    exists: false,
    updated_vault: false,
    reverted: false,
    height: 0,
    finalised_height: 0
  });

  // Protobuf with field 8 (updated_vault = 1) -> destination ActiveVault credited!
  const creditedBytes = concat(
    fieldStr(1, btcTxId),
    fieldVarint(3, 29_129_364),
    fieldVarint(7, 29_129_364),
    fieldVarint(8, 1)
  );
  const credited = decodeObservedTxInAbciResponse({
    result: { response: { code: 0, value: Buffer.from(creditedBytes).toString('base64') } }
  });
  assert.deepEqual(credited, {
    tx_id: btcTxId,
    exists: true,
    updated_vault: true,
    reverted: false,
    height: 29_129_364,
    finalised_height: 29_129_364
  });

  // TxOut protobuf with 1 broadcast BTC migrate, 1 pruned blank-hash BTC migrate, 1 unobserved ETH migrate
  const makeCoin = (ch, sym, amt) => fieldBytes(4, concat(
    fieldBytes(1, concat(fieldStr(1, ch), fieldStr(2, sym), fieldStr(3, sym))),
    fieldStr(2, amt)
  ));
  const txOutBytes = concat(
    fieldVarint(1, 29_129_192),
    fieldBytes(2, concat(
      fieldStr(1, 'BTC'),
      fieldStr(2, 'bc1qactive01'),
      fieldStr(3, 'thorpub1rethnyh'),
      makeCoin('BTC', 'BTC', '15751793911'),
      fieldStr(5, 'MIGRATE:29129192'),
      fieldStr(9, btcTxId)
    )),
    fieldBytes(2, concat(
      fieldStr(1, 'BTC'),
      fieldStr(2, 'bc1qactive01'),
      fieldStr(3, 'thorpub1rethnyh'),
      makeCoin('BTC', 'BTC', '7875886539'),
      fieldStr(5, 'MIGRATE:29129192'),
      fieldStr(9, blankTxId)
    )),
    fieldBytes(2, concat(
      fieldStr(1, 'ETH'),
      fieldStr(2, '0xactive01'),
      fieldStr(3, 'thorpub1rethnyh'),
      makeCoin('ETH', 'ETH', '50000000000'),
      fieldStr(5, 'MIGRATE:29129192')
    ))
  );
  const decodedTxOut = decodeTxOutAbciResponse({
    result: { response: { value: Buffer.from(txOutBytes).toString('base64') } }
  });
  assert.equal(decodedTxOut?.total_migrates, 3);
  assert.equal(decodedTxOut?.observed_migrates, 2);
  assert.equal(decodedTxOut?.unobserved_migrates, 1);
  assert.equal(decodedTxOut?.pruned_migrates, 1);
  assert.equal(decodedTxOut?.migrates.length, 1);
  assert.deepEqual(decodedTxOut?.migrates[0], {
    chain: 'BTC',
    asset: 'BTC.BTC',
    amount: '15751793911',
    to_address: 'bc1qactive01',
    vault_pub_key: 'thorpub1rethnyh',
    out_hash: btcTxId,
    memo: 'MIGRATE:29129192',
    round_height: 29_129_192
  });
});

test('buildChurnTrackerModel does not count BTC migration complete while unconfirmed migrates await ActiveVault credit (including post-drain tail)', () => {
  const rotationHeight = 29_125_592;
  const round6Height = rotationHeight + (5 * 720);
  const currentHeight = round6Height + 8;
  const retPub = 'thorpub1ret000000000000000000000000000000000000000000000000hnyh';
  const actPub = 'thorpub1act000000000000000000000000000000000000000000000000rhum';
  const txHash = '5CAF9E2BC2AE39BDC3DC7FDE13040B74935DEBCB5D540B9508EA8ADA86472DC5';

  // RetiringVault BTC dropped to 0 after outbound mempool observation, while ETH remains;
  // BTC migrate tx is NOT yet credited on ActiveVault.
  const model = buildChurnTrackerModel({
    height: currentHeight,
    asOf: '2026-12-17T03:56:00Z',
    network: { ...SAMPLE_NETWORK, vaults_migrating: true },
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [
      {
        status: 'ActiveVault',
        pub_key: actPub,
        status_since: rotationHeight,
        chains: ['BTC', 'ETH'],
        addresses: [{ chain: 'BTC', address: 'bc1qactive01' }],
        coins: [{ asset: 'BTC.BTC', amount: '10000000' }] // 0.1 BTC only
      },
      {
        status: 'RetiringVault',
        pub_key: retPub,
        status_since: rotationHeight,
        chains: ['BTC', 'ETH'],
        coins: [{ asset: 'ETH.ETH', amount: '10000000000' }] // 100 ETH left; 0 BTC left!
      }
    ],
    originVaults: {
      [`${retPub}:${rotationHeight}`]: {
        pub_key: retPub,
        status_since: rotationHeight,
        coins: [
          { asset: 'BTC.BTC', amount: '1000000000' }, // 10 BTC = $1,000,000
          { asset: 'ETH.ETH', amount: '10000000000' } // 100 ETH = $300,000
        ]
      }
    },
    uncreditedMigrates: [
      {
        out_hash: txHash,
        chain: 'BTC',
        asset: 'BTC.BTC',
        amount: '990000000', // 9.9 BTC = $990,000 in mempool!
        to_address: 'bc1qactive01',
        vault_pub_key: retPub,
        round_height: round6Height
      }
    ],
    nodes: [makeNode(1, { status_since: rotationHeight })],
    pools: SAMPLE_POOLS,
    outboundQueue: []
  });

  assert.equal(model.stage, 'MIGRATING');
  const btcRow = model.migration.chains.find((c) => c.chain === 'BTC');
  assert.ok(btcRow);
  assert.equal(btcRow.remaining_assets, 0);
  assert.equal(btcRow.uncredited_migrates, 1);
  assert.equal(btcRow.uncredited_value_usd, 990_000);
  // Must NOT be 100% — only 0.1 / 10 BTC = 1.0% credited!
  assert.equal(btcRow.progress_pct, 1);
  // BTC ($990K uncredited) sorts above ETH ($300K retiring).
  assert.equal(model.migration.chains[0].chain, 'BTC');

  // Retiring vault must NOT report 100% or drop BTC out of its unmigrated balance.
  assert.equal(model.migration.retiring_vaults[0].uncredited_migrates, 1);
  assert.equal(model.migration.retiring_vaults[0].progress_pct < 5, true);

  // Overall progress must NOT count $990K mempool BTC as migrated!
  // $10K credited out of $1.3M origin => ~0.8%
  assert.equal(model.migration.uncredited_migrate_count, 1);
  assert.equal(model.migration.uncredited_value_usd, 990_000);
  assert.equal(model.migration.progress_pct < 5, true);
  assert.equal(model.migration.uncredited_migrates[0].to_vault, '.rhum');

  // Post-drain confirmation tail: ALL retiring vaults are now InactiveVault and
  // network.vaults_migrating is false, YET BTC migrate is STILL unconfirmed!
  const tailModel = buildChurnTrackerModel({
    height: currentHeight + 20,
    asOf: '2026-12-17T03:58:00Z',
    network: { ...SAMPLE_NETWORK, vaults_migrating: false },
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [
      {
        status: 'ActiveVault',
        pub_key: actPub,
        status_since: rotationHeight,
        chains: ['BTC', 'ETH'],
        addresses: [{ chain: 'BTC', address: 'bc1qactive01' }],
        coins: [
          { asset: 'BTC.BTC', amount: '10000000' },
          { asset: 'ETH.ETH', amount: '10000000000' }
        ]
      }
    ],
    uncreditedMigrates: [
      {
        out_hash: txHash,
        chain: 'BTC',
        asset: 'BTC.BTC',
        amount: '990000000',
        to_address: 'bc1qactive01',
        vault_pub_key: retPub,
        round_height: round6Height
      }
    ],
    previousPayload: model,
    nodes: [makeNode(1, { status_since: rotationHeight })],
    pools: SAMPLE_POOLS,
    outboundQueue: []
  });

  assert.equal(tailModel.active, true);
  assert.equal(tailModel.stage, 'MIGRATING');
  assert.equal(tailModel.substage, 'MIGRATING_CONFIRMING');
  assert.equal(tailModel.migration.chains.find((c) => c.chain === 'BTC')?.progress_pct, 1);
  assert.equal(tailModel.migration.chains.find((c) => c.chain === 'ETH')?.progress_pct, 100);
  assert.equal(tailModel.migration.progress_pct < 30, true);

  // Once THORChain credits the new ActiveVault (uncreditedMigrates = []), churn completes to IDLE!
  const doneModel = buildChurnTrackerModel({
    height: currentHeight + 40,
    asOf: '2026-12-17T04:00:00Z',
    network: { ...SAMPLE_NETWORK, vaults_migrating: false },
    mimir: MAINNET_MIMIR,
    constants: MAINNET_CONSTANTS,
    vaults: [
      {
        status: 'ActiveVault',
        pub_key: actPub,
        status_since: rotationHeight,
        chains: ['BTC', 'ETH'],
        addresses: [{ chain: 'BTC', address: 'bc1qactive01' }],
        coins: [
          { asset: 'BTC.BTC', amount: '1000000000' },
          { asset: 'ETH.ETH', amount: '10000000000' }
        ]
      }
    ],
    uncreditedMigrates: [],
    previousPayload: tailModel,
    nodes: [makeNode(1, { status_since: rotationHeight })],
    pools: SAMPLE_POOLS,
    outboundQueue: []
  });

  assert.equal(doneModel.active, false);
  assert.equal(doneModel.stage, 'IDLE');
});
