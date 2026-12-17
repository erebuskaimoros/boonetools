import {
  buildChurnTrackerModel,
  parseTssKeygenTxSearchResults
} from '../../../shared/status/churn-tracker.js';

const E8 = 1e8;

const BASE_CHAINS = Object.freeze([
  'BTC', 'ETH', 'BSC', 'AVAX', 'GAIA', 'DOGE', 'LTC', 'BCH', 'BASE', 'XRP', 'SOL', 'TRON'
]);

const DEFAULT_CONSTANTS = Object.freeze({
  int_64_values: {
    ChurnInterval: 43_200,
    ChurnRetryInterval: 720,
    KeygenRetryInterval: 100,
    AsgardSize: 20,
    DesiredValidatorSet: 120,
    NumberOfNewNodesPerChurn: 4,
    ChurnMigrateRounds: 2,
    FundMigrationInterval: 720,
    SigningTransactionPeriod: 300,
    MaxAbsentKeygenReporters: 1,
    HaltChurning: 0,
    PauseChurnOnSigningHalt: 1
  }
});

const DEFAULT_MIMIR = Object.freeze({
  CHURNINTERVAL: 43_200,
  CHURNRETRYINTERVAL: 720,
  KEYGENRETRYINTERVAL: 100,
  CHURNMIGRATEROUNDS: 2,
  FUNDMIGRATIONINTERVAL: 720,
  HALTCHURNING: 0,
  PAUSECHURNONSIGNINGHALT: 0
});

const DEFAULT_POOLS = Object.freeze([
  { asset: 'BTC.BTC', balance_rune: String(12_000_000 * E8), balance_asset: String(310 * E8), asset_tor_price: String(82_000 * E8) },
  { asset: 'ETH.ETH', balance_rune: String(8_500_000 * E8), balance_asset: String(7_200 * E8), asset_tor_price: String(2_500 * E8) },
  { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', balance_rune: String(5_200_000 * E8), balance_asset: String(11_000_000 * E8), asset_tor_price: String(1 * E8) },
  { asset: 'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7', balance_rune: String(3_100_000 * E8), balance_asset: String(6_500_000 * E8), asset_tor_price: String(1 * E8) },
  { asset: 'BSC.BNB', balance_rune: String(2_400_000 * E8), balance_asset: String(8_100 * E8), asset_tor_price: String(620 * E8) },
  { asset: 'BSC.USDC-0X8AC76A51CC950D9822D68B83FE1AD97B32CD580D', balance_rune: String(1_100_000 * E8), balance_asset: String(2_300_000 * E8), asset_tor_price: String(1 * E8) },
  { asset: 'BASE.ETH', balance_rune: String(1_400_000 * E8), balance_asset: String(1_180 * E8), asset_tor_price: String(2_500 * E8) },
  { asset: 'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913', balance_rune: String(1_900_000 * E8), balance_asset: String(4_000_000 * E8), asset_tor_price: String(1 * E8) },
  { asset: 'AVAX.AVAX', balance_rune: String(950_000 * E8), balance_asset: String(82_000 * E8), asset_tor_price: String(24 * E8) },
  { asset: 'AVAX.USDC-0XB97EF9EF8734C71904D8002F8B6BC66DD9C48A6E', balance_rune: String(750_000 * E8), balance_asset: String(1_580_000 * E8), asset_tor_price: String(1 * E8) },
  { asset: 'DOGE.DOGE', balance_rune: String(1_800_000 * E8), balance_asset: String(21_000_000 * E8), asset_tor_price: String(0.18 * E8) },
  { asset: 'LTC.LTC', balance_rune: String(1_200_000 * E8), balance_asset: String(28_000 * E8), asset_tor_price: String(90 * E8) },
  { asset: 'GAIA.ATOM', balance_rune: String(800_000 * E8), balance_asset: String(350_000 * E8), asset_tor_price: String(4.8 * E8) },
  { asset: 'XRP.XRP', balance_rune: String(1_600_000 * E8), balance_asset: String(1_550_000 * E8), asset_tor_price: String(2.2 * E8) },
  { asset: 'SOL.SOL', balance_rune: String(2_100_000 * E8), balance_asset: String(27_500 * E8), asset_tor_price: String(160 * E8) },
  { asset: 'TRON.TRX', balance_rune: String(600_000 * E8), balance_asset: String(5_200_000 * E8), asset_tor_price: String(0.24 * E8) }
]);

const REAL_READY_SUFFIXES = [
  '336z5tre', 'esy2n3sg', '9k4m2pva', '7w8x3qnc', '4t6y5rhd', '2m9v8wke', '6p3n4zjf'
];

const REAL_LEAVING_SUFFIXES = [
  'a9c4k2mp', 'b7d8m3nq', 'c5f2p6rt', 'e3h9r4sw', 'f8j6t5vy', 'd2gu5psw'
];

export const CHURN_PREVIEW_SCENARIOS = Object.freeze([
  'keygen-signing',
  'keygen-retrying',
  'keygen-blamed',
  'keygen-xmr',
  'migrating',
  'migrating-confirming',
  'migrating-gas-hold',
  'migrating-halt',
  'idle'
]);

function makeAddress(prefix, idx, suffixOverride = '') {
  const suffix = suffixOverride || `${prefix}${String(idx).padStart(4, '0')}`;
  return `thor1preview00000000000000000000${suffix}`.slice(0, 43);
}

function makePubKey(tag, idx, suffixOverride = '') {
  const suffix = suffixOverride || `${tag}${String(idx).padStart(4, '0')}`;
  return `thorpub1addwnpepq000000000000000000000000000000000000000${suffix}`;
}

function makeActiveNodes(count, statusSince, leavingCount = 6) {
  const nodes = [];
  for (let i = 0; i < count; i += 1) {
    const isLeaving = i < leavingCount;
    const suffix = isLeaving ? REAL_LEAVING_SUFFIXES[i] : `ac${String(i).padStart(4, '0')}`;
    const address = makeAddress('act', i, suffix);
    const pubKey = makePubKey('npk', i, suffix);
    const isScoreLeave = isLeaving && i === leavingCount - 1;
    const isForcedLeave = false;
    const isOldVer = !isLeaving && i >= 60 && i % 5 === 0;
    nodes.push({
      node_address: address,
      status: 'Active',
      status_since: statusSince,
      active_block_height: statusSince,
      version: isOldVer ? '3.22.0' : '3.22.2',
      preflight_status: {
        status: isOldVer ? 'Standby' : 'Ready',
        reason: isOldVer ? 'node account does not meet minimum version requirement' : 'OK',
        code: isOldVer ? 1 : 0
      },
      total_bond: String((420_000 + ((count - i) * 3_500)) * E8),
      requested_to_leave: isLeaving && !isScoreLeave && !isForcedLeave,
      forced_to_leave: isForcedLeave,
      leave_height: isScoreLeave ? 486_192_637 : 0,
      pub_key_set: { secp256k1: pubKey, ed25519: '' }
    });
  }
  return nodes;
}

function makeReadyNodes(count, statusSince) {
  const nodes = [];
  for (let i = 0; i < count; i += 1) {
    const suffix = REAL_READY_SUFFIXES[i] || `rd${String(i).padStart(4, '0')}`;
    const address = makeAddress('rdy', i, suffix);
    const pubKey = makePubKey('rpk', i, suffix);
    nodes.push({
      node_address: address,
      status: 'Ready',
      status_since: statusSince,
      active_block_height: 0,
      version: '3.22.2',
      preflight_status: { status: 'Ready', reason: 'OK', code: 0 },
      total_bond: String((510_000 + ((count - i) * 18_000)) * E8),
      requested_to_leave: false,
      forced_to_leave: false,
      leave_height: 0,
      pub_key_set: { secp256k1: pubKey, ed25519: '' }
    });
  }
  return nodes;
}

function makeOldDeficitInactiveVaults(statusSince) {
  return [1, 2, 3, 4].map((idx) => ({
    pub_key: makePubKey('oldinact', idx, `def${idx}`),
    status: 'InactiveVault',
    status_since: statusSince - (idx * 43_200),
    block_height: statusSince - (idx * 43_200),
    chains: ['BTC', 'ETH'],
    coins: [],
    deficit_count: 1,
    membership: []
  }));
}

function makeBaseActiveVaults(statusSince, membersPool, extraVaults = []) {
  const vaults = [];
  const sliceSize = Math.ceil(membersPool.length / 5);
  for (let i = 0; i < 5; i += 1) {
    const members = membersPool.slice(i * sliceSize, (i + 1) * sliceSize).map((n) => n.pub_key_set.secp256k1);
    vaults.push({
      pub_key: makePubKey('asgact', i + 1, `act${i + 1}`),
      status: 'ActiveVault',
      status_since: statusSince,
      block_height: statusSince,
      chains: [...BASE_CHAINS],
      coins: [
        { asset: 'BTC.BTC', amount: String(60 * E8) },
        { asset: 'ETH.ETH', amount: String(1_200 * E8) },
        { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(2_200_000 * E8) }
      ],
      membership: members
    });
  }
  return [...vaults, ...extraVaults, ...makeOldDeficitInactiveVaults(statusSince)];
}

function makeKeygenTx(hash, height, events) {
  return {
    hash,
    height: String(height),
    tx_result: {
      code: 0,
      events
    }
  };
}

function makeSuccessEvents(pubKey, keygenHeight, memberAddresses, medianDurationMs) {
  return [
    {
      type: 'tss_keygen_success',
      attributes: [
        { key: 'pubkey', value: pubKey },
        { key: 'height', value: String(keygenHeight) },
        { key: 'members', value: memberAddresses.join(',') }
      ]
    },
    {
      type: 'tss_keygen',
      attributes: [
        { key: 'pubkey', value: pubKey },
        { key: 'median_duration_ms', value: String(medianDurationMs) }
      ]
    }
  ];
}

function buildKeygenDataset({
  height,
  attemptHeight,
  lastChurnHeight,
  completedSpecs,
  failures = [],
  partialVotes = [],
  includeXmr = false,
  haltChurning = false,
  chainMismatch = false,
  nowMs
}) {
  const activeNodes = makeActiveNodes(95, lastChurnHeight, 6);
  const readyNodes = makeReadyNodes(7, attemptHeight);
  const continuingActive = activeNodes.slice(6); // 89 continuing active nodes
  const allNodes = [...activeNodes, ...readyNodes];

  // Partition 96 target nodes (89 continuing + 7 ready) into 5 buckets (19, 19, 20, 19, 19)
  // keeping the first 2 ready nodes (336z5tre, esy2n3sg) in pending buckets 4 & 5 to mirror live mainnet!
  const placedReady = readyNodes.slice(2); // 5 ready nodes in finalized buckets
  const pendingReady = readyNodes.slice(0, 2); // 2 ready nodes in pending buckets
  const buckets = [
    [...placedReady.slice(0, 2), ...continuingActive.slice(0, 17)],  // 19
    [...placedReady.slice(2, 4), ...continuingActive.slice(17, 34)], // 19
    [...placedReady.slice(4, 5), ...continuingActive.slice(34, 53)], // 20
    [...pendingReady.slice(0, 1), ...continuingActive.slice(53, 71)], // 19
    [...pendingReady.slice(1, 2), ...continuingActive.slice(71, 89)]  // 19
  ];

  const extraActiveVaults = includeXmr
    ? [{
        pub_key: makePubKey('xmractive', 1, 'xmra'),
        pub_key_frost: 'xmr_frost_active_key_preview',
        status: 'ActiveVault',
        status_since: lastChurnHeight,
        block_height: lastChurnHeight,
        chains: ['THOR', 'XMR'],
        coins: [],
        membership: activeNodes.map((n) => n.pub_key_set.secp256k1)
      }]
    : [];

  const vaults = makeBaseActiveVaults(lastChurnHeight, activeNodes, extraActiveVaults);
  const initVaults = [];
  const txs = [];
  const tssPoolVotes = [];

  const PREVIEW_KEYGEN_IDS = [
    'dab8da7ebe18f35071fd963c174e2fd53f4b5c7a487024cc1810a2b1bacd30ae',
    '08300fca6d4512a0f44d8f29e5cb94a4822f10c31987bcde20f95a13d8f02112',
    '29f7533eb2019c8e12a3b4c5d6e7f809102132435465768798a9bacbdcedfe0f',
    '03e6102e8475a6b7c8d9e0f102132435465768798a9bacbdcedfe0f112233445',
    'e2a40286c8192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3'
  ];

  const keygenBlock = {
    height: attemptHeight,
    keygens: [
      ...buckets.map((bucket, idx) => ({
        id: PREVIEW_KEYGEN_IDS[idx],
        type: 1,
        family: 'asgard',
        members: bucket.map((n) => n.pub_key_set.secp256k1)
      })),
      ...(includeXmr
        ? [{
            id: 'ecdaa44fa49911223344556677889900aabbccddeeff00112233445566778899',
            type: 2,
            family: 'xmr',
            members: [...continuingActive, ...readyNodes].map((n) => n.pub_key_set.secp256k1)
          }]
        : [])
    ]
  };

  completedSpecs.forEach((spec, idx) => {
    const members = spec.family === 'xmr'
      ? [...continuingActive, ...readyNodes]
      : (buckets[spec.bucketIndex ?? idx] || []);
    const pubKey = makePubKey('initv', idx + 1, spec.suffix);
    const chains = spec.chains || (spec.family === 'xmr' ? ['THOR', 'XMR'] : [...BASE_CHAINS]);
    initVaults.push({
      pub_key: pubKey,
      ...(spec.family === 'xmr' ? { pub_key_frost: `xmr_frost_${spec.suffix}` } : {}),
      status: 'InitVault',
      block_height: spec.blockHeight,
      keygen_height: attemptHeight,
      chains,
      membership: members.map((n) => n.pub_key_set.secp256k1)
    });
    txs.push(makeKeygenTx(
      `PREVIEWKEYGENSUCCESS${String(idx + 1).padStart(44, '0')}`,
      spec.blockHeight,
      makeSuccessEvents(pubKey, attemptHeight, members.map((n) => n.node_address), spec.durationMs)
    ));
    const pubKeys = members.map((n) => n.pub_key_set.secp256k1);
    const voterId = `voter_ok_${idx + 1}`;
    members.forEach((member, mIdx) => {
      tssPoolVotes.push({
        id: voterId,
        pool_pub_key: pubKey,
        pool_pub_key_frost: spec.family === 'xmr' ? `xmr_frost_${spec.suffix}` : '',
        keygen_type: spec.family === 'xmr' ? 2 : 1,
        family: spec.family === 'xmr' ? 'xmr' : 'asgard',
        pub_keys: pubKeys,
        height: attemptHeight,
        tx_height: mIdx < 13 ? spec.blockHeight : spec.blockHeight + 1,
        tx_id: `VOTEOK${idx}_${mIdx}`,
        signer: member.node_address,
        chains,
        keygen_time_ms: Math.max(15_000, spec.durationMs + ((mIdx % 5) - 2) * 1_400),
        is_success: true,
        blames: []
      });
    });
  });

  for (const failure of failures) {
    txs.push(makeKeygenTx(
      failure.txId,
      failure.txHeight,
      [{
        type: 'tss_keygen_failure',
        attributes: [
          { key: 'height', value: String(attemptHeight) },
          { key: 'round', value: failure.round },
          { key: 'reason', value: failure.reason },
          { key: 'is_unicast', value: String(Boolean(failure.isUnicast)) },
          { key: 'blame', value: failure.blamedIndices.map((idx) => allNodes[idx].node_address).join(',') }
        ]
      }]
    ));
    if (failure.bucketIndex != null && buckets[failure.bucketIndex]) {
      const members = buckets[failure.bucketIndex];
      const pubKeys = members.map((n) => n.pub_key_set.secp256k1);
      const blamedPubKeys = failure.blamedIndices.map((idx) => allNodes[idx].pub_key_set.secp256k1);
      const blamedAddrSet = new Set(failure.blamedIndices.map((idx) => allNodes[idx].node_address));
      const reporters = members.filter((m) => !blamedAddrSet.has(m.node_address));
      reporters.forEach((member, mIdx) => {
        tssPoolVotes.push({
          id: `voter_blame_${failure.bucketIndex}`,
          pool_pub_key: '',
          pool_pub_key_frost: '',
          keygen_type: 1,
          family: 'asgard',
          pub_keys: pubKeys,
          height: attemptHeight,
          tx_height: failure.txHeight,
          tx_id: `VOTEBLAME_${failure.bucketIndex}_${mIdx}`,
          signer: member.node_address,
          chains: [...BASE_CHAINS],
          keygen_time_ms: 41_200,
          is_success: false,
          blames: [{
            fail_reason: failure.reason,
            round: failure.round,
            is_unicast: Boolean(failure.isUnicast),
            blame_pubkeys: blamedPubKeys
          }]
        });
      });
    }
  }

  for (const pv of partialVotes) {
    const members = buckets[pv.bucketIndex];
    if (!members) continue;
    const pubKeys = members.map((n) => n.pub_key_set.secp256k1);
    const voters = members.slice(0, pv.voteCount);
    const candidateKey = pv.kind === 'success' ? makePubKey('candv', pv.bucketIndex + 1, pv.suffix || 'p8k2') : '';
    const blamedPubKeys = pv.kind === 'blame'
      ? (pv.blamedMemberOffsets || [0]).map((off) => members[off]?.pub_key_set?.secp256k1).filter(Boolean)
      : [];
    voters.forEach((member, mIdx) => {
      tssPoolVotes.push({
        id: `partial_${pv.kind}_${pv.bucketIndex}`,
        pool_pub_key: candidateKey,
        pool_pub_key_frost: '',
        keygen_type: 1,
        family: 'asgard',
        pub_keys: pubKeys,
        height: attemptHeight,
        tx_height: height - 1,
        tx_id: `PVOTE_${pv.bucketIndex}_${mIdx}`,
        signer: member.node_address,
        chains: [...BASE_CHAINS],
        keygen_time_ms: 42_500 + mIdx * 900,
        is_success: pv.kind === 'success',
        blames: pv.kind === 'blame'
          ? [{
              fail_reason: pv.reason || 'signers fail to sync before keygen/keysign',
              round: pv.round || '',
              is_unicast: false,
              blame_pubkeys: blamedPubKeys
            }]
          : []
      });
    });
  }

  return buildChurnTrackerModel({
    height,
    nowMs,
    asOf: new Date(nowMs).toISOString(),
    secondsPerBlock: 6,
    network: {
      vaults_migrating: false,
      rune_price_in_tor: String(2.1 * E8),
      block_time_ms: 6_000
    },
    mimir: {
      ...DEFAULT_MIMIR,
      ...(haltChurning ? { HALTCHURNING: 1 } : {})
    },
    constants: DEFAULT_CONSTANTS,
    vaults,
    nodes: allNodes,
    pools: DEFAULT_POOLS,
    initVaults,
    txSearch: parseTssKeygenTxSearchResults(txs, lastChurnHeight + 1),
    keygenBlock,
    tssPoolVotes,
    chainMismatchEvents: chainMismatch
  });
}

function buildMigrationDataset({
  height,
  rotationHeight,
  mimirOverrides = {},
  retiringVaultConfigs,
  activeCoinsByVault,
  originCoinsByVault,
  outboundQueue = [],
  uncreditedMigrates = [],
  nowMs
}) {
  const prevChurnHeight = rotationHeight - 43_200;
  const continuing = makeActiveNodes(89, prevChurnHeight, 0);
  const entered = makeReadyNodes(7, rotationHeight).map((node) => ({
    ...node,
    status: 'Active',
    active_block_height: rotationHeight,
    status_since: rotationHeight
  }));
  const left = makeActiveNodes(6, rotationHeight, 6).map((node, idx) => ({
    ...node,
    status: idx === 0 ? 'Disabled' : 'Standby',
    forced_to_leave: idx === 0,
    requested_to_leave: idx > 0 && idx < 5,
    leave_height: idx === 5 ? 486_192_637 : 0,
    status_since: rotationHeight
  }));
  const activeNodes = [...continuing, ...entered];
  const allNodes = [...activeNodes, ...left];

  const activeVaults = [0, 1, 2, 3, 4].map((idx) => ({
    pub_key: makePubKey('newasg', idx + 1, `nva${idx + 1}`),
    status: 'ActiveVault',
    status_since: rotationHeight,
    block_height: rotationHeight,
    chains: [...BASE_CHAINS],
    coins: activeCoinsByVault[idx] || [],
    membership: activeNodes.slice(idx * 19, (idx + 1) * 19).map((n) => n.pub_key_set.secp256k1)
  }));

  const retiringVaults = retiringVaultConfigs.map((cfg, idx) => ({
    pub_key: cfg.pubKey || makePubKey('retasg', idx + 1, cfg.suffix),
    status: 'RetiringVault',
    status_since: rotationHeight,
    block_height: prevChurnHeight,
    chains: cfg.chains || [...BASE_CHAINS],
    coins: cfg.coins,
    deficit: cfg.hasDeficit ? [{ asset: 'ETH.ETH', amount: '150000' }] : [],
    pending_tx_block_heights: cfg.pendingTxHeights || [],
    membership: []
  }));

  const originVaults = {};
  retiringVaults.forEach((vault, idx) => {
    if (originCoinsByVault[idx]) {
      originVaults[`${vault.pub_key}:${rotationHeight}`] = {
        pub_key: vault.pub_key,
        status_since: rotationHeight,
        coins: originCoinsByVault[idx]
      };
    }
  });

  return buildChurnTrackerModel({
    height,
    nowMs,
    asOf: new Date(nowMs).toISOString(),
    secondsPerBlock: 6,
    network: {
      vaults_migrating: true,
      rune_price_in_tor: String(2.1 * E8),
      block_time_ms: 6_000
    },
    mimir: {
      ...DEFAULT_MIMIR,
      ...mimirOverrides
    },
    constants: DEFAULT_CONSTANTS,
    vaults: [...activeVaults, ...retiringVaults, ...makeOldDeficitInactiveVaults(prevChurnHeight)],
    nodes: allNodes,
    pools: DEFAULT_POOLS,
    outboundQueue,
    uncreditedMigrates,
    originVaults
  });
}

/**
 * Build a deterministic, realistic ChurnTrackerModel for local development
 * visual verification (`?churnPreview=<scenario>`). Every scenario runs through
 * the real `buildChurnTrackerModel()` from `shared/status/churn-tracker.js`.
 *
 * @param {string} scenario
 * @param {number} [nowMs]
 */
export function buildChurnPreviewScenario(scenario, nowMs = Date.now()) {
  const effectiveNowMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0
    ? Number(nowMs)
    : Date.now();
  const key = String(scenario || '').trim().toLowerCase();
  const lastChurnHeight = 28_766_910;
  const attemptHeight = 29_080_830;

  if (key === 'keygen-signing') {
    return buildKeygenDataset({
      height: attemptHeight + 24,
      attemptHeight,
      lastChurnHeight,
      completedSpecs: [
        { bucketIndex: 0, suffix: 'qn9qqzvm8x', blockHeight: attemptHeight + 9, durationMs: 44_200 },
        { bucketIndex: 1, suffix: 'feks0wkk20', blockHeight: attemptHeight + 14, durationMs: 52_800 }
      ],
      partialVotes: [
        { bucketIndex: 2, kind: 'success', voteCount: 9, suffix: 'k9p2' }
      ],
      nowMs: effectiveNowMs
    });
  }

  if (key === 'keygen-retrying') {
    // Mirrors the live 3/5 mainnet churn attempt @ 29,080,830 observed at block 29,081,170.
    return buildKeygenDataset({
      height: 29_081_170,
      attemptHeight,
      lastChurnHeight,
      completedSpecs: [
        { bucketIndex: 0, suffix: 'qn9qqzvm8x', blockHeight: 29_080_839, durationMs: 48_300 },
        { bucketIndex: 1, suffix: 'feks0wkk20', blockHeight: 29_080_840, durationMs: 50_400 },
        { bucketIndex: 2, suffix: '2aqsp8xs82', blockHeight: 29_080_852, durationMs: 124_500 }
      ],
      nowMs: effectiveNowMs
    });
  }

  if (key === 'keygen-blamed') {
    return buildKeygenDataset({
      height: attemptHeight + 185,
      attemptHeight,
      lastChurnHeight,
      completedSpecs: [
        { bucketIndex: 0, suffix: 'qn9qqzvm8x', blockHeight: attemptHeight + 11, durationMs: 49_100 },
        { bucketIndex: 1, suffix: 'feks0wkk20', blockHeight: attemptHeight + 16, durationMs: 63_400 }
      ],
      failures: [{
        bucketIndex: 3,
        txId: '9F4E2D1C8B7A6054321FEDCBA9876543210FEDCBA9876543210ABCDEF1234567',
        txHeight: attemptHeight + 142,
        round: 'keygen_2',
        reason: 'timeout waiting for keygen round 2 unicast messages from peer(s)',
        isUnicast: true,
        blamedIndices: [95, 62, 74]
      }],
      nowMs: effectiveNowMs
    });
  }

  if (key === 'keygen-xmr') {
    return buildKeygenDataset({
      height: attemptHeight + 128,
      attemptHeight,
      lastChurnHeight,
      includeXmr: true,
      completedSpecs: [
        { bucketIndex: 0, suffix: 'qn9qqzvm8x', blockHeight: attemptHeight + 10, durationMs: 46_200 },
        { bucketIndex: 1, suffix: 'feks0wkk20', blockHeight: attemptHeight + 12, durationMs: 51_000 },
        { bucketIndex: 2, suffix: '2aqsp8xs82', blockHeight: attemptHeight + 18, durationMs: 88_400 },
        { bucketIndex: 3, suffix: '8v3m9krt44', blockHeight: attemptHeight + 21, durationMs: 74_900 },
        { family: 'xmr', suffix: 'xmrfrost01', blockHeight: attemptHeight + 35, durationMs: 162_000 }
      ],
      nowMs: effectiveNowMs
    });
  }

  if (key === 'migrating') {
    const rotationHeight = 29_081_240;
    const height = rotationHeight + 290;
    const originPerVault = [
      { asset: 'BTC.BTC', amount: String(62 * E8) },
      { asset: 'ETH.ETH', amount: String(1_400 * E8) },
      { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(2_600_000 * E8) },
      { asset: 'BSC.BNB', amount: String(1_600 * E8) },
      { asset: 'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913', amount: String(900_000 * E8) },
      { asset: 'SOL.SOL', amount: String(5_500 * E8) },
      { asset: 'XRP.XRP', amount: String(310_000 * E8) },
      { asset: 'DOGE.DOGE', amount: String(4_200_000 * E8) },
      { asset: 'LTC.LTC', amount: String(5_600 * E8) }
    ];
    const ret1Key = makePubKey('retasg', 1, 'k9m2');
    const ret2Key = makePubKey('retasg', 2, 'p4x8');
    const ret3Key = makePubKey('retasg', 3, 'v7q3');

    return buildMigrationDataset({
      height,
      rotationHeight,
      originCoinsByVault: [originPerVault, originPerVault, originPerVault],
      activeCoinsByVault: [
        [
          { asset: 'BTC.BTC', amount: String(128 * E8) },
          { asset: 'ETH.ETH', amount: String(2_850 * E8) },
          { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(5_200_000 * E8) },
          { asset: 'BSC.BNB', amount: String(3_400 * E8) },
          { asset: 'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913', amount: String(1_950_000 * E8) },
          { asset: 'SOL.SOL', amount: String(13_500 * E8) },
          { asset: 'XRP.XRP', amount: String(780_000 * E8) },
          { asset: 'DOGE.DOGE', amount: String(12_600_000 * E8) },
          { asset: 'LTC.LTC', amount: String(16_800 * E8) }
        ]
      ],
      retiringVaultConfigs: [
        {
          pubKey: ret1Key,
          suffix: 'k9m2',
          coins: [
            { asset: 'BTC.BTC', amount: String(26 * E8) },
            { asset: 'ETH.ETH', amount: String(610 * E8) },
            { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(1_150_000 * E8) },
            { asset: 'SOL.SOL', amount: String(1_800 * E8) },
            { asset: 'XRP.XRP', amount: String(110_000 * E8) }
          ],
          pendingTxHeights: [height - 14, height - 8]
        },
        {
          pubKey: ret2Key,
          suffix: 'p4x8',
          coins: [
            { asset: 'BTC.BTC', amount: String(19 * E8) },
            { asset: 'ETH.ETH', amount: String(490 * E8) },
            { asset: 'BSC.BNB', amount: String(740 * E8) },
            { asset: 'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913', amount: String(420_000 * E8) }
          ],
          pendingTxHeights: [height - 10]
        },
        {
          pubKey: ret3Key,
          suffix: 'v7q3',
          coins: [
            { asset: 'BTC.BTC', amount: String(13 * E8) },
            { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(820_000 * E8) },
            { asset: 'BSC.BNB', amount: String(510 * E8) }
          ],
          pendingTxHeights: [height - 6]
        }
      ],
      outboundQueue: [
        { chain: 'BTC', memo: `MIGRATE:${rotationHeight}`, height: rotationHeight, vault_pub_key: ret1Key, coin: { asset: 'BTC.BTC', amount: String(24 * E8) } },
        { chain: 'ETH', memo: `MIGRATE:${rotationHeight}`, height: rotationHeight, vault_pub_key: ret1Key, coin: { asset: 'ETH.ETH', amount: String(450 * E8) } },
        { chain: 'ETH', memo: `MIGRATE:${rotationHeight}`, height: rotationHeight, vault_pub_key: ret2Key, coin: { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(800_000 * E8) } },
        { chain: 'BSC', memo: `MIGRATE:${rotationHeight}`, height: rotationHeight, vault_pub_key: ret2Key, coin: { asset: 'BSC.BNB', amount: String(550 * E8) } },
        { chain: 'SOL', memo: `MIGRATE:${rotationHeight}`, height: rotationHeight, vault_pub_key: ret1Key, coin: { asset: 'SOL.SOL', amount: String(1_800 * E8) } }
      ],
      nowMs: effectiveNowMs
    });
  }

  if (key === 'migrating-confirming') {
    // Mirrors mainnet block 29,129,200 where BTC MIGRATE outbounds were broadcast &
    // debited from retiring vaults (retiring BTC = 0) while still sitting in the
    // Bitcoin mempool awaiting L1 confirmations & ActiveVault credit.
    const rotationHeight = 29_125_592;
    const round6Height = rotationHeight + (5 * 720);
    const height = round6Height + 8;
    const ret1Key = makePubKey('retasg', 1, 'hnyh');
    const ret2Key = makePubKey('retasg', 2, 'tpll');
    const ret3Key = makePubKey('retasg', 3, 'axzs');

    return buildMigrationDataset({
      height,
      rotationHeight,
      originCoinsByVault: [
        [
          { asset: 'BTC.BTC', amount: String(157.52 * E8) },
          { asset: 'ETH.ETH', amount: String(1_200 * E8) },
          { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(1_400_000 * E8) },
          { asset: 'SOL.SOL', amount: String(9_000 * E8) }
        ],
        [
          { asset: 'BTC.BTC', amount: String(90.61 * E8) },
          { asset: 'ETH.ETH', amount: String(950 * E8) },
          { asset: 'LTC.LTC', amount: String(14_000 * E8) }
        ],
        [
          { asset: 'BTC.BTC', amount: String(61.87 * E8) },
          { asset: 'ETH.ETH', amount: String(850 * E8) },
          { asset: 'DOGE.DOGE', amount: String(15_000_000 * E8) }
        ]
      ],
      activeCoinsByVault: [
        [
          { asset: 'BTC.BTC', amount: String(0.34 * E8) },
          { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(1_400_000 * E8) },
          { asset: 'SOL.SOL', amount: String(9_000 * E8) }
        ],
        [
          { asset: 'LTC.LTC', amount: String(14_000 * E8) }
        ],
        [
          { asset: 'DOGE.DOGE', amount: String(15_000_000 * E8) }
        ]
      ],
      retiringVaultConfigs: [
        {
          pubKey: ret1Key,
          suffix: 'hnyh',
          coins: [{ asset: 'ETH.ETH', amount: String(1_200 * E8) }]
        },
        {
          pubKey: ret2Key,
          suffix: 'tpll',
          coins: [{ asset: 'ETH.ETH', amount: String(950 * E8) }]
        },
        {
          pubKey: ret3Key,
          suffix: 'axzs',
          coins: [{ asset: 'ETH.ETH', amount: String(850 * E8) }]
        }
      ],
      outboundQueue: [],
      uncreditedMigrates: [
        {
          out_hash: '5CAF9E2BC2AE39BDC3DC7FDE13040B74935DEBCB5D540B9508EA8ADA86472DC5',
          chain: 'BTC',
          asset: 'BTC.BTC',
          amount: String(157.52 * E8),
          vault_pub_key: ret1Key,
          to_vault: '.nva1',
          round_height: round6Height
        },
        {
          out_hash: '95F228C938D492E8B9044BA05AE6BD8B2B7696525B543E6AE893C9C743E049D0',
          chain: 'BTC',
          asset: 'BTC.BTC',
          amount: String(90.61 * E8),
          vault_pub_key: ret2Key,
          to_vault: '.nva2',
          round_height: round6Height
        },
        {
          out_hash: '4E27C4C3B6A15EFAE040D350DAA58955B3CDD21F2900D8A378854525AD0F69A5',
          chain: 'BTC',
          asset: 'BTC.BTC',
          amount: String(61.53 * E8),
          vault_pub_key: ret3Key,
          to_vault: '.nva3',
          round_height: round6Height
        }
      ],
      nowMs: effectiveNowMs
    });
  }

  if (key === 'migrating-gas-hold') {
    const rotationHeight = 29_081_240;
    const height = rotationHeight + 860; // Round 2 of 2 (final non-gas round -> gas hold active!)
    const originPerVault = [
      { asset: 'BTC.BTC', amount: String(60 * E8) },
      { asset: 'ETH.ETH', amount: String(1_300 * E8) },
      { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(2_500_000 * E8) },
      { asset: 'BSC.BNB', amount: String(1_400 * E8) },
      { asset: 'BSC.USDC-0X8AC76A51CC950D9822D68B83FE1AD97B32CD580D', amount: String(600_000 * E8) },
      { asset: 'BASE.ETH', amount: String(240 * E8) },
      { asset: 'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913', amount: String(850_000 * E8) },
      { asset: 'DOGE.DOGE', amount: String(4_000_000 * E8) }
    ];
    const ret1Key = makePubKey('retasg', 1, 'gh01');
    const ret2Key = makePubKey('retasg', 2, 'gh02');
    const ret3Key = makePubKey('retasg', 3, 'dust');

    return buildMigrationDataset({
      height,
      rotationHeight,
      originCoinsByVault: [originPerVault, originPerVault, originPerVault],
      activeCoinsByVault: [
        [
          { asset: 'BTC.BTC', amount: String(180 * E8) },
          { asset: 'ETH.ETH', amount: String(3_650 * E8) },
          { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(7_200_000 * E8) },
          { asset: 'BSC.BNB', amount: String(4_050 * E8) },
          { asset: 'BSC.USDC-0X8AC76A51CC950D9822D68B83FE1AD97B32CD580D', amount: String(1_750_000 * E8) },
          { asset: 'BASE.ETH', amount: String(690 * E8) },
          { asset: 'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913', amount: String(2_500_000 * E8) },
          { asset: 'DOGE.DOGE', amount: String(12_000_000 * E8) }
        ]
      ],
      retiringVaultConfigs: [
        {
          pubKey: ret1Key,
          suffix: 'gh01',
          coins: [
            { asset: 'ETH.ETH', amount: String(145 * E8) },
            { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(220_000 * E8) },
            { asset: 'BASE.ETH', amount: String(18 * E8) },
            { asset: 'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913', amount: String(48_000 * E8) }
          ],
          pendingTxHeights: [height - 12]
        },
        {
          pubKey: ret2Key,
          suffix: 'gh02',
          hasDeficit: true,
          coins: [
            { asset: 'BSC.BNB', amount: String(92 * E8) },
            { asset: 'BSC.USDC-0X8AC76A51CC950D9822D68B83FE1AD97B32CD580D', amount: String(45_000 * E8) }
          ],
          pendingTxHeights: [height - 9]
        },
        {
          pubKey: ret3Key,
          suffix: 'dust',
          coins: [
            { asset: 'BTC.BTC', amount: '6500' } // <= 10,000 satoshis dust threshold -> sub_dust_only!
          ]
        }
      ],
      outboundQueue: [
        { chain: 'ETH', memo: `MIGRATE:${rotationHeight + 720}`, height: rotationHeight + 720, vault_pub_key: ret1Key, coin: { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(220_000 * E8) } },
        { chain: 'BSC', memo: `MIGRATE:${rotationHeight + 720}`, height: rotationHeight + 720, vault_pub_key: ret2Key, coin: { asset: 'BSC.USDC-0X8AC76A51CC950D9822D68B83FE1AD97B32CD580D', amount: String(45_000 * E8) } }
      ],
      nowMs: effectiveNowMs
    });
  }

  if (key === 'migrating-halt') {
    const rotationHeight = 29_081_240;
    const height = rotationHeight + 480;
    const ret1Key = makePubKey('retasg', 1, 'hl01');
    const ret2Key = makePubKey('retasg', 2, 'hl02');

    return buildMigrationDataset({
      height,
      rotationHeight,
      mimirOverrides: {
        HALTCHURNING: 1,
        HALTSIGNINGETH: 1,
        HALTSIGNINGBTC: 1
      },
      originCoinsByVault: [],
      activeCoinsByVault: [
        [
          { asset: 'BTC.BTC', amount: String(95 * E8) },
          { asset: 'ETH.ETH', amount: String(1_850 * E8) },
          { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(3_800_000 * E8) },
          { asset: 'LTC.LTC', amount: String(12_000 * E8) },
          { asset: 'SOL.SOL', amount: String(14_000 * E8) }
        ]
      ],
      retiringVaultConfigs: [
        {
          pubKey: ret1Key,
          suffix: 'hl01',
          coins: [
            { asset: 'BTC.BTC', amount: String(42 * E8) },
            { asset: 'ETH.ETH', amount: String(780 * E8) },
            { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: String(1_600_000 * E8) }
          ],
          pendingTxHeights: [rotationHeight + 2]
        },
        {
          pubKey: ret2Key,
          suffix: 'hl02',
          coins: [
            { asset: 'LTC.LTC', amount: String(3_800 * E8) },
            { asset: 'SOL.SOL', amount: String(2_100 * E8) }
          ],
          pendingTxHeights: [rotationHeight + 10]
        }
      ],
      outboundQueue: [
        { chain: 'BTC', memo: `MIGRATE:${rotationHeight}`, height: rotationHeight, vault_pub_key: ret1Key, coin: { asset: 'BTC.BTC', amount: String(42 * E8) } },
        { chain: 'ETH', memo: `MIGRATE:${rotationHeight}`, height: rotationHeight, vault_pub_key: ret1Key, coin: { asset: 'ETH.ETH', amount: String(780 * E8) } },
        { chain: 'LTC', memo: `MIGRATE:${rotationHeight}`, height: rotationHeight, vault_pub_key: ret2Key, coin: { asset: 'LTC.LTC', amount: String(3_800 * E8) } }
      ],
      nowMs: effectiveNowMs
    });
  }

  if (key === 'idle') {
    const activeNodes = makeActiveNodes(95, lastChurnHeight, 0);
    return buildChurnTrackerModel({
      height: lastChurnHeight + 12_400,
      nowMs: effectiveNowMs,
      asOf: new Date(effectiveNowMs).toISOString(),
      secondsPerBlock: 6,
      network: {
        vaults_migrating: false,
        rune_price_in_tor: String(2.1 * E8),
        block_time_ms: 6_000
      },
      mimir: DEFAULT_MIMIR,
      constants: DEFAULT_CONSTANTS,
      vaults: makeBaseActiveVaults(lastChurnHeight, activeNodes),
      nodes: activeNodes,
      pools: DEFAULT_POOLS
    });
  }

  return null;
}

export function getChurnPreviewModel(scenario, nowMs = Date.now()) {
  return buildChurnPreviewScenario(scenario, nowMs);
}
