import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BRUNE_CONTRACT_ADDRESS,
  compareSemver,
  computeExogenousVaultSummary,
  filterNodes,
  findMaxAbleToLeave,
  formatCountdownTimer,
  normalizeIspGroup,
  normalizeNodesDashboard,
  normalizeScheduledUpgrades,
  resolveEffectiveBondCap,
  sortNodes
} from '../src/lib/nodes/model.js';

function makeNode(overrides = {}) {
  return {
    node_address: 'thor1aaa000000000000000000000000000000aaaa',
    node_operator_address: 'thor1op0000000000000000000000000000000op01',
    status: 'Active',
    total_bond: '100000000000000', // 1,000,000 RUNE
    current_award: '2000000000000', // 20,000 RUNE
    slash_points: 100,
    version: '3.21.6',
    ip_address: '5.161.20.9',
    active_block_height: 28_000_000,
    status_since: 28_000_000,
    requested_to_leave: false,
    forced_to_leave: false,
    maintenance: false,
    missing_blocks: 0,
    jail: { release_height: 0, reason: '' },
    preflight_status: { code: 0, status: 'Ready', reason: 'OK' },
    bond_providers: {
      node_operator_fee: '2000', // 20%
      providers: [
        { bond_address: 'thor1op0000000000000000000000000000000op01', bond: '60000000000000' },
        { bond_address: 'thor1bp0000000000000000000000000000000bp02', bond: '40000000000000' }
      ]
    },
    observe_chains: [
      { chain: 'BTC', height: 900_000 },
      { chain: 'ETH', height: 22_000_000 }
    ],
    current_vault: 'thorpub1vault1111',
    vault_count: 3,
    ...overrides
  };
}

test('resolveEffectiveBondCap computes exact 2/3 bottom-set hard cap and stats', () => {
  // 6 nodes sorted: 300k, 400k, 500k, 800k, 1.2M, 2.0M -> floor(6*2/3)=4 -> index 3 = 800k
  const metrics = resolveEffectiveBondCap([2_000_000, 300_000, 800_000, 500_000, 1_200_000, 400_000]);
  assert.equal(metrics.maxEffectiveBondRune, 800_000);
  assert.equal(metrics.effectiveSecurityBondRune, 2_000_000);
  assert.equal(metrics.minBondRune, 300_000);
  assert.equal(metrics.maxBondRune, 2_000_000);
  assert.equal(metrics.medianBondRune, 650_000);
});

test('normalizeIspGroup collapses legal entity variants cleanly', () => {
  assert.equal(normalizeIspGroup('Amazon.com, Inc.'), 'AWS');
  assert.equal(normalizeIspGroup('Amazon Technologies Inc.'), 'AWS');
  assert.equal(normalizeIspGroup('Hetzner Online GmbH'), 'Hetzner');
  assert.equal(normalizeIspGroup('The Constant Company, LLC'), 'Vultr');
  assert.equal(normalizeIspGroup('LeaseWeb Netherlands B.V.'), 'Leaseweb');
  assert.equal(normalizeIspGroup(''), 'Unknown');
});

test('compareSemver compares multi-digit version segments numerically', () => {
  assert.ok(compareSemver('3.21.10', '3.21.6') > 0);
  assert.equal(compareSemver('3.21.6', 'v3.21.6'), 0);
  assert.ok(compareSemver('3.20.9', '3.21.0') < 0);
});

test('normalizeNodesDashboard computes ThorNode v3.18+ churn forecast, dual chain health, and distributions', () => {
  const nowMs = Date.parse('2026-12-07T18:00:00Z');
  const lastChurnMs = nowMs - 10 * 86_400 * 1000; // 10 days ago
  // 12 active nodes (below DESIREDVALIDATORSET=20) -> maxRemove = 12 - (floor(24/3)+1) = 3
  const fillerActives = Array.from({ length: 9 }, (_, i) => makeNode({
    node_address: `thor1fil000000000000000000000000000000f00${i}`,
    total_bond: '100000000000000', // 1.0M
    active_block_height: 27_500_000 + i * 1000,
    status_since: 27_500_000 + i * 1000,
    slash_points: 100,
    version: '3.21.6',
    ip_address: '5.161.20.9'
  }));
  const snapshot = {
    network: {
      rune_price_in_tor: '50000000', // $0.50
      available_pools_rune: '200000000000000',
      vaults_migrating: false
    },
    mimir: {
      MINIMUMBONDINRUNE: 30_000_000_000_000, // 300k RUNE
      NUMBEROFNEWNODESPERCHURN: 2,
      DESIREDVALIDATORSET: 20, // active 12 < 20 -> LOW bond does NOT churn out!
      CHURNINTERVAL: 43_200,
      HALTCHURNING: 1
    },
    constants: { int_64_values: { MaxBondProviders: 100 } },
    version: { current: '3.21.5', next: '3.21.6', next_since_height: 28_950_000 },
    lastblock: [{ thorchain: 28_999_500 }],
    churns: [{ height: '28855500', date: String(lastChurnMs * 1e6) }],
    bifrost_scanners: [
      {
        node_address: 'thor1aaa000000000000000000000000000000aaaa',
        scanner: {
          BTC: { healthy: true, scanner_height_diff: 0, block_scanner_height: 900_000, chain_height: 900_000 },
          ETH: { healthy: true, scanner_height_diff: 0, block_scanner_height: 22_000_000, chain_height: 22_000_000 }
        }
      },
      {
        node_address: 'thor1bbb000000000000000000000000000000bbbb',
        scanner: {
          BTC: { healthy: false, scanner_height_diff: 12, block_scanner_height: 899_988, chain_height: 900_000 },
          ETH: { healthy: true, scanner_height_diff: 0, block_scanner_height: 22_000_000, chain_height: 22_000_000 }
        }
      }
    ],
    nodes: [
      // Active 1: healthy, oldest status_since
      makeNode({
        node_address: 'thor1aaa000000000000000000000000000000aaaa',
        total_bond: '120000000000000', // 1.2M
        active_block_height: 25_000_000,
        status_since: 25_000_000,
        slash_points: 50,
        version: '3.21.6',
        ip_address: '5.161.20.9'
      }),
      // Active 2: highest slash + unhealthy BTC bifrost + outdated version + lagging ETH
      makeNode({
        node_address: 'thor1bbb000000000000000000000000000000bbbb',
        total_bond: '90000000000000', // 900k
        active_block_height: 27_000_000,
        status_since: 27_000_000,
        slash_points: 15_000,
        version: '3.21.5',
        ip_address: '3.16.237.169',
        observe_chains: [
          { chain: 'BTC', height: 900_000 },
          { chain: 'ETH', height: 21_999_990 }
        ]
      }),
      // Active 3: lowest bond + requested_to_leave
      makeNode({
        node_address: 'thor1ccc000000000000000000000000000000cccc',
        total_bond: '40000000000000', // 400k
        active_block_height: 28_500_000,
        status_since: 28_500_000,
        slash_points: 10,
        requested_to_leave: true,
        version: '3.21.6',
        ip_address: '5.161.20.9'
      }),
      ...fillerActives,
      // Standby eligible #1 (highest bond, joining #1)
      makeNode({
        node_address: 'thor1ddd000000000000000000000000000000dddd',
        status: 'Standby',
        total_bond: '150000000000000', // 1.5M
        current_award: '0',
        preflight_status: { code: 0, status: 'Ready', reason: 'OK' }
      }),
      // Standby eligible #2 (joining #2)
      makeNode({
        node_address: 'thor1eee000000000000000000000000000000eeee',
        status: 'Standby',
        total_bond: '80000000000000', // 800k
        current_award: '0',
        preflight_status: { code: 0, status: 'Ready', reason: 'OK' }
      }),
      // Standby ineligible (below 300k min bond)
      makeNode({
        node_address: 'thor1fff000000000000000000000000000000ffff',
        status: 'Standby',
        total_bond: '10000000000000', // 100k
        current_award: '0',
        preflight_status: { code: 0, status: 'Ready', reason: 'OK' }
      }),
      // Whitelisted
      makeNode({
        node_address: 'thor1ggg000000000000000000000000000000gggg',
        status: 'Whitelisted',
        total_bond: '0',
        current_award: '0',
        preflight_status: { code: 1, status: 'Standby', reason: 'not enough bond' }
      })
    ]
  };

  const ipInfo = {
    '5.161.20.9': { isp: 'Hetzner Online GmbH', countryCode: 'US' },
    '3.16.237.169': { isp: 'Amazon.com, Inc.', countryCode: 'DE' }
  };

  const model = normalizeNodesDashboard({
    snapshot,
    ipInfo,
    liveHead: { height: 28_999_550 },
    nowMs
  });

  assert.equal(model.currentHeight, 28_999_550);
  assert.equal(model.runePriceUsd, 0.5);
  assert.equal(model.churn.isPaused, true);
  assert.equal(model.churnForecast.lowBondChurnActive, false);
  assert.deepEqual(model.counts, {
    active: 12,
    eligible: 2,
    standby: 3,
    whitelisted: 1,
    disabled: 0,
    all: 16
  });

  const nodeA = model.nodes.find((n) => n.shortAddr === 'aaaa');
  const nodeB = model.nodes.find((n) => n.shortAddr === 'bbbb');
  const nodeC = model.nodes.find((n) => n.shortAddr === 'cccc');
  const nodeD = model.nodes.find((n) => n.shortAddr === 'dddd');
  const nodeE = model.nodes.find((n) => n.shortAddr === 'eeee');
  const nodeF = model.nodes.find((n) => n.shortAddr === 'ffff');

  // Churn-out flags: C=LEAVE (no LOW because 12 < 20), B=BAD (marked before VER), A=OLD
  assert.deepEqual(nodeA.churnOutFlags.map((f) => f.code), ['OLD']);
  assert.deepEqual(nodeB.churnOutFlags.map((f) => f.code), ['BAD']);
  assert.deepEqual(nodeC.churnOutFlags.map((f) => f.code), ['LEAVE']);

  // Dual chain health
  assert.equal(nodeA.healthState, 'ok');
  assert.equal(nodeB.healthState, 'err');
  assert.equal(nodeB.unhealthyScanners[0].chain, 'BTC');
  assert.equal(nodeB.laggingChains[0].chain, 'ETH');
  assert.equal(nodeB.laggingChains[0].label, '-10');

  // Standby eligibility & join forecast (limit = toRemove 3 + newNodes 2 = 5; 2 eligible both join)
  assert.equal(nodeD.isEligible, true);
  assert.equal(nodeD.joinRank, 1);
  assert.equal(nodeE.isEligible, true);
  assert.equal(nodeE.joinRank, 2);
  assert.equal(nodeF.isEligible, false);

  // Churn bond delta: 3 leaving (1.2M + 900k + 400k = 2.5M), 2 entering (1.5M + 800k = 2.3M) -> -200k RUNE
  assert.equal(model.churnForecast.leavingCount, 3);
  assert.equal(model.churnForecast.enteringCount, 2);
  assert.equal(model.churnForecast.netBondDeltaRune, -200_000);
  assert.equal(model.churnForecast.netBondDeltaUsd, -100_000);

  // Version & ISP breakdown
  assert.equal(model.latestVersion, '3.21.6');
  assert.equal(model.activeStats.latestVersionCount, 11);
  assert.equal(model.ispBreakdown[0].group, 'Hetzner');
  assert.equal(model.ispBreakdown[0].count, 11);
  assert.equal(model.ispBreakdown[1].group, 'AWS');

  // Filtering & sorting: starring does not change default sort position
  const starredSet = new Set([nodeC.nodeAddress]);
  const sortedActiveDefault = sortNodes(
    filterNodes(model.nodes, { tab: 'active', starredSet }),
    { field: 'totalBondRune', direction: 'desc', starredSet }
  );
  assert.equal(sortedActiveDefault[0].shortAddr, 'aaaa');
  assert.notEqual(sortedActiveDefault[0].shortAddr, 'cccc');

  // Explicit pinStarred still pins when requested
  const sortedActivePinned = sortNodes(
    filterNodes(model.nodes, { tab: 'active', starredSet }),
    { field: 'totalBondRune', direction: 'desc', pinStarred: true, starredSet }
  );
  assert.equal(sortedActivePinned[0].shortAddr, 'cccc');
  assert.equal(sortedActivePinned[1].shortAddr, 'aaaa');

  const searchedProvider = filterNodes(model.nodes, { tab: 'all', search: 'bp02' });
  assert.equal(searchedProvider.length, 16);

  const laggingOnly = filterNodes(model.nodes, { tab: 'active', quickFilter: 'lagging' });
  assert.deepEqual(laggingOnly.map((n) => n.shortAddr), ['bbbb']);
});

test('ThorNode markLowBondActor only marks LOW at capacity, marks VER after grace blocks, and joins toRemove + newNodes', () => {
  assert.equal(findMaxAbleToLeave(3), 0);
  assert.equal(findMaxAbleToLeave(6), 1);
  assert.equal(findMaxAbleToLeave(95), 31);

  const makePool = (desiredValidatorSet, nextSinceHeight) => {
    const activeNodes = Array.from({ length: 12 }, (_, i) => makeNode({
      node_address: `thor1act000000000000000000000000000000a0${String(i).padStart(2, '0')}`,
      total_bond: String((400_000 + i * 100_000) * 1e8), // a000 is lowest bond (400k)
      status_since: 26_000_000 + i * 10_000, // a000 oldest unless bumped
      slash_points: i === 5 ? 50_000 : 100, // a005 is BAD
      version: i === 7 ? '3.21.5' : '3.21.6' // a007 is low version
    }));
    // Make a001 oldest so a000 is uniquely lowest bond and not oldest
    activeNodes[0].status_since = 28_000_000;
    activeNodes[1].status_since = 25_000_000;

    const eligibleStandby = Array.from({ length: 6 }, (_, i) => makeNode({
      node_address: `thor1stb000000000000000000000000000000s0${String(i).padStart(2, '0')}`,
      status: 'Standby',
      total_bond: String((1_200_000 - i * 50_000) * 1e8),
      current_award: '0',
      preflight_status: { code: 0, status: 'Ready', reason: 'OK' }
    }));

    return normalizeNodesDashboard({
      snapshot: {
        network: { rune_price_in_tor: '50000000' },
        mimir: {
          MINIMUMBONDINRUNE: 30_000_000_000_000,
          DESIREDVALIDATORSET: desiredValidatorSet,
          NUMBEROFNEWNODESPERCHURN: 2,
          MAXNODETOCHURNOUTFORLOWVERSION: 3,
          CHURNOUTFORLOWVERSIONBLOCKS: 21_600
        },
        version: { current: '3.21.5', next: '3.21.6', next_since_height: nextSinceHeight },
        lastblock: [{ thorchain: 29_000_000 }],
        churns: [{ height: '28800000', date: String(Date.parse('2026-12-01T00:00:00Z') * 1e6) }],
        nodes: [...activeNodes, ...eligibleStandby]
      },
      nowMs: Date.parse('2026-12-07T00:00:00Z')
    });
  };

  // Below capacity (12 < 120) and past low-version grace (29,000,000 >= 28,900,000 + 21,600):
  // BAD (a005), VER (a007), OLD (a001) churn out; a000 (lowest bond) does NOT!
  // toRemove = 3, limit = 3 + 2 = 5 -> 5 of 6 eligible standby nodes join!
  const belowCap = makePool(120, 28_900_000);
  assert.equal(belowCap.churnForecast.lowBondChurnActive, false);
  assert.deepEqual(belowCap.nodes.find((n) => n.shortAddr === 'a000').churnOutFlags, []);
  assert.deepEqual(belowCap.nodes.find((n) => n.shortAddr === 'a005').churnOutFlags.map((f) => f.code), ['BAD']);
  assert.deepEqual(belowCap.nodes.find((n) => n.shortAddr === 'a007').churnOutFlags.map((f) => f.code), ['VER']);
  assert.deepEqual(belowCap.nodes.find((n) => n.shortAddr === 'a001').churnOutFlags.map((f) => f.code), ['OLD']);
  assert.equal(belowCap.churnForecast.leavingCount, 3);
  assert.equal(belowCap.churnForecast.enteringCount, 5);

  // At capacity (12 >= 12) and BEFORE low-version grace (29,000,000 < 28,990,000 + 21,600):
  // BAD (a005), LOW (a000), OLD (a001) churn out; a007 (low version) NOT yet marked!
  // Capacity slots = 12 - (12 - 3) = 3 -> exactly 3 enter to hold capacity at 12.
  const atCap = makePool(12, 28_990_000);
  assert.equal(atCap.churnForecast.lowBondChurnActive, true);
  assert.deepEqual(atCap.nodes.find((n) => n.shortAddr === 'a000').churnOutFlags.map((f) => f.code), ['LOW']);
  assert.deepEqual(atCap.nodes.find((n) => n.shortAddr === 'a007').churnOutFlags, []);
  assert.equal(atCap.churnForecast.leavingCount, 3);
  assert.equal(atCap.churnForecast.enteringCount, 3);
});

test('BAD diagnostics, JAIL details, RUNEBond, and bRUNE indicators normalize and filter cleanly', () => {
  const activeNodes = Array.from({ length: 12 }, (_, i) => makeNode({
    node_address: `thor1prg000000000000000000000000000000p0${String(i).padStart(2, '0')}`,
    slash_points: i === 0 ? 150_000 : 30_000,
    jail: i === 0
      ? { release_height: 28_999_900, reason: 'failed to perform keysign' }
      : i === 1
        ? { release_height: 29_000_600, reason: 'node account failed to perform keygen' }
        : { release_height: 0, reason: '' },
    bond_providers: {
      node_operator_fee: '1500',
      providers: i === 2
        ? [
          { bond_address: 'thor1op0000000000000000000000000000000op01', bond: '80000000000000' },
          { bond_address: BRUNE_CONTRACT_ADDRESS, bond: '20000000000000' }
        ]
        : [{ bond_address: 'thor1op0000000000000000000000000000000op01', bond: '100000000000000' }]
    }
  }));

  const model = normalizeNodesDashboard({
    snapshot: {
      network: { rune_price_in_tor: '50000000' },
      mimir: { DESIREDVALIDATORSET: 120, BADVALIDATORREDLINE: 20 },
      version: { current: '3.21.6', next: '3.21.6', next_since_height: 28_900_000 },
      lastblock: [{ thorchain: 29_000_000 }],
      churns: [{ height: '28800000', date: String(Date.parse('2026-12-01T00:00:00Z') * 1e6) }],
      brune_nodes: {
        contract: BRUNE_CONTRACT_ADDRESS,
        minted: '481428186906437',
        bond: '454570029202384',
        capacity: '432739617666884',
        nodes: [
          { addr: activeNodes[0].node_address, bond: '0', capacity: '20000000000000', fee: '0.2', status: 'active', is_leaving: false },
          { addr: activeNodes[1].node_address, bond: '20000000000000', capacity: '0', fee: '0.2', status: 'active', is_leaving: false }
        ]
      },
      runebond_nodes: [
        { node_address: activeNodes[1].node_address, min_rune: 100_000_000_000, max_rune: 50_000_000_000_000, description: 'Community node' }
      ],
      nodes: [
        ...activeNodes,
        { node_address: '', status: 'Unknown', total_bond: '0' },
        { node_address: '', status: 'Unknown', total_bond: '0' }
      ]
    },
    nowMs: Date.parse('2026-12-07T00:00:00Z')
  });

  // Empty Unknown placeholders must be filtered out so every row has a unique nodeAddress key
  assert.equal(model.counts.all, 12);
  assert.equal(model.nodes.every((n) => n.nodeAddress.length > 0), true);

  const p00 = model.nodes.find((n) => n.shortAddr === 'p000');
  const p01 = model.nodes.find((n) => n.shortAddr === 'p001');
  const p02 = model.nodes.find((n) => n.shortAddr === 'p002');

  // BAD diagnostics include slash stats & recent jail reason
  const badFlag = p00.churnOutFlags.find((f) => f.code === 'BAD');
  assert.ok(badFlag);
  assert.ok(badFlag.details.some((line) => line.includes('150,000')));
  assert.ok(badFlag.details.some((line) => line.includes('failed to perform keysign')));
  const leavingBad = model.churnForecast.leavingNodes.find((n) => n.shortAddr === 'p000');
  assert.ok(leavingBad.flagDetails[0].details.length >= 2);

  // JAIL details
  assert.equal(p01.isJailed, true);
  assert.equal(p01.jailBlocksLeft, 600);
  assert.equal(p01.jailReason, 'node account failed to perform keygen');
  assert.ok(p01.jailSecondsLeft > 0);

  // RUNEBond & bRUNE (contract accepting, contract full, and bond_providers fallback)
  assert.equal(p00.brune.acceptingBond, true);
  assert.equal(p00.brune.capacityRune, 200_000);
  assert.equal(p01.brune.acceptingBond, false);
  assert.equal(p01.brune.bondedRune, 200_000);
  assert.equal(p01.runebond.available, true);
  assert.equal(p01.runebond.minRune, 1000);
  assert.equal(p01.runebond.capacityRune, 500_000);
  assert.equal(p01.runebond.url, `https://app.runebond.com/nodes/${p01.nodeAddress}`);
  assert.equal(p02.brune.isListed, true);
  assert.equal(p02.brune.fromContract, false);
  assert.equal(p02.providers.some((p) => p.isBruneContract), true);

  // Quick filters for RUNEBond & bRUNE
  assert.deepEqual(filterNodes(model.nodes, { tab: 'active', quickFilter: 'runebond' }).map((n) => n.shortAddr), ['p001']);
  assert.deepEqual(filterNodes(model.nodes, { tab: 'active', quickFilter: 'brune' }).map((n) => n.shortAddr), ['p000', 'p001', 'p002']);
});

test('computeExogenousVaultSummary and BOND / VAULT ratio exclude RUNE and inactive vaults', () => {
  const vaultSnapshot = {
    pools: [
      { asset: 'BTC.BTC', balance_asset: '10000000000', asset_tor_price: '10000000000000' }, // 100 BTC @ $100k = $10M pooled
      { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', balance_asset: '500000000000000', asset_tor_price: '100000000' } // $5M pooled
    ],
    vaults: [
      {
        status: 'ActiveVault',
        coins: [
          { asset: 'BTC.BTC', amount: '12000000000' }, // $12M
          { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', amount: '700000000000000' }, // $7M
          { asset: 'THOR.RUNE', amount: '999999999999999' } // excluded!
        ]
      },
      {
        status: 'RetiringVault',
        coins: [{ asset: 'BTC.BTC', amount: '1000000000' }] // $1M
      },
      {
        status: 'InactiveVault',
        coins: [{ asset: 'BTC.BTC', amount: '50000000000' }] // excluded!
      }
    ],
    tradeUnits: [{ asset: 'ETH~USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', depth: '200000000000000' }], // $2M trade
    securedAssets: [{ asset: 'BTC-BTC', depth: '1000000000' }] // $1M secured
  };

  const summary = computeExogenousVaultSummary(vaultSnapshot);
  assert.equal(summary.activeVaultCount, 1);
  assert.equal(summary.retiringVaultCount, 1);
  assert.equal(summary.totalExogenousVaultUsd, 20_000_000);
  assert.equal(summary.pooledExogenousUsd, 15_000_000);
  assert.equal(summary.tradeAssetsUsd, 2_000_000);
  assert.equal(summary.securedAssetsUsd, 1_000_000);
  assert.equal(summary.otherVaultUsd, 2_000_000);

  // Active bond: 60M RUNE @ $0.50 = $30M -> BOND / VAULT = 30M / 20M = 1.50x
  const model = normalizeNodesDashboard({
    snapshot: {
      network: { rune_price_in_tor: '50000000', effective_security_bond: '4000000000000000' }, // $20M eff bond -> 1.00x
      nodes: [makeNode({ total_bond: '6000000000000000' })],
      lastblock: [{ thorchain: 29_000_000 }]
    },
    vaultSnapshot,
    nowMs: Date.parse('2026-12-07T00:00:00Z')
  });

  assert.equal(model.activeStats.exogenousVaultUsd, 20_000_000);
  assert.equal(model.activeStats.bondToVaultRatio, 1.5);
  assert.equal(model.activeStats.effectiveBondToVaultRatio, 1.0);
});

test('normalizeScheduledUpgrades filters approved future proposals and formats live countdowns', () => {
  const nowMs = Date.parse('2026-12-08T03:00:00Z');
  const upgrades = normalizeScheduledUpgrades([
    { name: '3.21.6', height: 28_900_000, approved: true, approved_percent: '88.0', approvers: ['a', 'b'] }, // already passed
    { name: '3.23.0', height: 29_100_000, approved: false, approved_percent: '40.0', approvers: ['a'] }, // not approved
    { name: '3.22.0', height: 29_048_000, approved: true, approved_percent: '74.74', approvers: Array(71).fill('thor1x') }
  ], {
    currentHeight: 29_000_000,
    secondsPerBlock: 6,
    nowMs
  });

  assert.equal(upgrades.length, 1);
  assert.equal(upgrades[0].displayVersion, 'v3.22.0');
  assert.equal(upgrades[0].height, 29_048_000);
  assert.equal(upgrades[0].blocksRemaining, 48_000);
  assert.equal(upgrades[0].secondsRemaining, 288_000); // 3d 8h
  assert.equal(upgrades[0].approverCount, 71);
  assert.equal(upgrades[0].approvedPercent, 74.74);
  assert.equal(formatCountdownTimer(288_000), '3d 08h 00m 00s');
  assert.equal(formatCountdownTimer(3661), '01h 01m 01s');
  assert.equal(formatCountdownTimer(45), '00m 45s');
});

test('non-Active standby nodes do not treat stale observe_chains heights as unhealthy', () => {
  const model = normalizeNodesDashboard({
    snapshot: {
      network: { rune_price_in_tor: '50000000' },
      lastblock: [{ thorchain: 29_000_000 }],
      bifrost_scanners: [
        {
          node_address: 'thor1stb000000000000000000000000000000zhk6',
          scanner: {
            BTC: { healthy: true, scanner_height_diff: 0, block_scanner_height: 979_855, chain_height: 979_855 },
            ETH: { healthy: true, scanner_height_diff: 4, block_scanner_height: 26_615_738, chain_height: 26_615_742 }
          }
        },
        {
          node_address: 'thor1stb000000000000000000000000000000badb',
          scanner: {
            BTC: { healthy: false, scanner_height_diff: 25, block_scanner_height: 979_830, chain_height: 979_855 },
            ETH: { healthy: true, scanner_height_diff: 0, block_scanner_height: 26_615_742, chain_height: 26_615_742 }
          }
        }
      ],
      nodes: [
        makeNode({
          node_address: 'thor1act000000000000000000000000000000act1',
          status: 'Active',
          observe_chains: [
            { chain: 'BTC', height: 979_855 },
            { chain: 'ETH', height: 26_615_742 }
          ]
        }),
        // Standby with stale historical observe_chains from last active churn + healthy live Bifrost scanners
        makeNode({
          node_address: 'thor1stb000000000000000000000000000000zhk6',
          status: 'Standby',
          observe_chains: [
            { chain: 'BTC', height: 976_898 },
            { chain: 'ETH', height: 26_462_958 }
          ]
        }),
        // Standby with stale observe_chains and one unhealthy Bifrost scanner
        makeNode({
          node_address: 'thor1stb000000000000000000000000000000badb',
          status: 'Standby',
          observe_chains: [
            { chain: 'BTC', height: 976_898 },
            { chain: 'ETH', height: 26_462_958 }
          ]
        }),
        // Standby with stale observe_chains and no live Bifrost probe
        makeNode({
          node_address: 'thor1stb000000000000000000000000000000nopb',
          status: 'Standby',
          observe_chains: [
            { chain: 'BTC', height: 881_824 },
            { chain: 'ETH', height: 22_000_000 }
          ]
        })
      ]
    },
    nowMs: Date.parse('2026-12-12T17:00:00Z')
  });

  const healthyStandby = model.nodes.find((n) => n.shortAddr === 'zhk6');
  const badBifrostStandby = model.nodes.find((n) => n.shortAddr === 'badb');
  const unprobedStandby = model.nodes.find((n) => n.shortAddr === 'nopb');

  assert.equal(healthyStandby.healthState, 'ok');
  assert.equal(healthyStandby.allChainsSynced, true);
  assert.equal(healthyStandby.allScannersHealthy, true);
  assert.equal(healthyStandby.healthyScannerCount, 2);
  assert.deepEqual(healthyStandby.laggingChains, []);
  assert.deepEqual(healthyStandby.unhealthyScanners, []);
  assert.equal(healthyStandby.chains[0].obsApplicable, false);
  assert.equal(healthyStandby.chains[0].state, 'ok');
  assert.equal(healthyStandby.chains[0].diffLabel, '✓');
  assert.equal(healthyStandby.chains[0].scannerBlockHeight, 979_855);

  assert.equal(badBifrostStandby.healthState, 'err');
  assert.equal(badBifrostStandby.allScannersHealthy, false);
  assert.equal(badBifrostStandby.unhealthyScanners.length, 1);
  assert.equal(badBifrostStandby.unhealthyScanners[0].chain, 'BTC');
  assert.equal(badBifrostStandby.chains.find((c) => c.chain === 'BTC').state, 'err');
  assert.equal(badBifrostStandby.chains.find((c) => c.chain === 'ETH').state, 'ok');

  assert.equal(unprobedStandby.healthState, 'unknown');
  assert.deepEqual(unprobedStandby.laggingChains, []);
  assert.equal(unprobedStandby.chains[0].state, 'unknown');
  assert.equal(unprobedStandby.chains[0].diffLabel, '—');

  // Lagging filter includes only actually lagging/errored nodes, not healthy or unprobed standby nodes
  const laggingStandby = filterNodes(model.nodes, { tab: 'standby', quickFilter: 'lagging' });
  assert.deepEqual(laggingStandby.map((n) => n.shortAddr), ['badb']);
});

test('scanner-only pre-observation chains like XMR appear in matrix and evaluate paused vs missing vs unhalted states cleanly', () => {
  const baseSnapshot = {
    network: { rune_price_in_tor: '50000000' },
    lastblock: [{ thorchain: 29_150_000 }],
    bifrost_scanners: [
      {
        node_address: 'thor1act000000000000000000000000000000xmr1',
        scanner: {
          BTC: { healthy: true, scanner_height_diff: 0, block_scanner_height: 980_000, chain_height: 980_000 },
          ETH: { healthy: true, scanner_height_diff: 0, block_scanner_height: 26_600_000, chain_height: 26_600_000 },
          THOR: { healthy: false, scanner_height_diff: 0, block_scanner_height: 29_150_000, chain_height: 29_150_000 },
          XMR: { healthy: false, scanner_height_diff: 1200, block_scanner_height: 3_831_150, chain_height: 3_832_350 }
        }
      },
      {
        node_address: 'thor1act000000000000000000000000000000xmr2',
        scanner: {
          BTC: { healthy: true, scanner_height_diff: 0, block_scanner_height: 980_000, chain_height: 980_000 },
          ETH: { healthy: true, scanner_height_diff: 0, block_scanner_height: 26_600_000, chain_height: 26_600_000 },
          XMR: { healthy: false, scanner_height_diff: 5000, block_scanner_height: 3_820_000, chain_height: 3_831_000 }
        }
      },
      {
        node_address: 'thor1act000000000000000000000000000000noxm',
        scanner: {
          BTC: { healthy: true, scanner_height_diff: 0, block_scanner_height: 980_000, chain_height: 980_000 },
          ETH: { healthy: true, scanner_height_diff: 0, block_scanner_height: 26_600_000, chain_height: 26_600_000 }
        }
      }
    ],
    nodes: [
      makeNode({
        node_address: 'thor1act000000000000000000000000000000xmr1',
        observe_chains: [{ chain: 'BTC', height: 980_000 }, { chain: 'ETH', height: 26_600_000 }]
      }),
      makeNode({
        node_address: 'thor1act000000000000000000000000000000xmr2',
        observe_chains: [{ chain: 'BTC', height: 980_000 }, { chain: 'ETH', height: 26_600_000 }]
      }),
      makeNode({
        node_address: 'thor1act000000000000000000000000000000noxm',
        observe_chains: [{ chain: 'BTC', height: 980_000 }, { chain: 'ETH', height: 26_600_000 }]
      }),
      makeNode({
        node_address: 'thor1act000000000000000000000000000000nopb',
        observe_chains: [{ chain: 'BTC', height: 980_000 }, { chain: 'ETH', height: 26_600_000 }]
      })
    ]
  };

  // Pre-launch with HALTSCANNERXMR=1 & HALTXMRCHAIN=1
  const halted = normalizeNodesDashboard({
    snapshot: { ...baseSnapshot, mimir: { HALTSCANNERXMR: 1, HALTXMRCHAIN: 1 } },
    nowMs: Date.parse('2026-12-20T22:00:00Z')
  });
  assert.deepEqual(halted.observedChains, ['BTC', 'ETH', 'XMR'], 'XMR included from scanners; THOR excluded');
  assert.equal(halted.chainReadiness.XMR.preObservation, true);
  assert.equal(halted.chainReadiness.XMR.scannerHalted, true);
  assert.equal(halted.chainReadiness.XMR.activeSynced, 1);
  assert.equal(halted.chainReadiness.XMR.activeMissing, 1);
  assert.equal(halted.chainReadiness.XMR.activeNoProbe, 1);

  const synced = halted.nodes.find((n) => n.shortAddr === 'xmr1');
  const syncing = halted.nodes.find((n) => n.shortAddr === 'xmr2');
  const missing = halted.nodes.find((n) => n.shortAddr === 'noxm');
  const noProbe = halted.nodes.find((n) => n.shortAddr === 'nopb');

  assert.equal(synced.healthState, 'ok');
  assert.deepEqual(synced.unhealthyScanners, []);
  const syncedXmr = synced.chains.find((c) => c.chain === 'XMR');
  assert.equal(syncedXmr.state, 'ok');
  assert.equal(syncedXmr.matrixLabel, '✓');
  assert.equal(syncedXmr.scannerStatus, 'paused-synced');

  const syncingXmr = syncing.chains.find((c) => c.chain === 'XMR');
  assert.equal(syncingXmr.state, 'err');
  assert.equal(syncingXmr.matrixLabel, '-1k+');
  assert.equal(syncingXmr.scannerStatus, 'paused-syncing');

  assert.equal(missing.healthState, 'ok');
  assert.deepEqual(missing.missingPreObsChains, ['XMR']);
  const missingXmr = missing.chains.find((c) => c.chain === 'XMR');
  assert.equal(missingXmr.state, 'warn');
  assert.equal(missingXmr.matrixLabel, '×');
  assert.equal(missingXmr.scannerStatus, 'missing');

  const noProbeXmr = noProbe.chains.find((c) => c.chain === 'XMR');
  assert.equal(noProbeXmr.state, 'unknown');
  assert.equal(noProbeXmr.matrixLabel, '—');
  assert.equal(noProbeXmr.scannerStatus, 'no-probe');

  // Once HALTSCANNERXMR & HALTXMRCHAIN are lifted, unhealthy XMR scanner flags as err
  const unhalted = normalizeNodesDashboard({
    snapshot: { ...baseSnapshot, mimir: { HALTSCANNERXMR: 0, HALTXMRCHAIN: 0 } },
    nowMs: Date.parse('2026-12-20T22:00:00Z')
  });
  const unhaltedXmr1 = unhalted.nodes.find((n) => n.shortAddr === 'xmr1');
  assert.equal(unhaltedXmr1.healthState, 'err');
  assert.equal(unhaltedXmr1.unhealthyScanners[0].chain, 'XMR');
  assert.equal(unhaltedXmr1.chains.find((c) => c.chain === 'XMR').matrixLabel, '!');
});
