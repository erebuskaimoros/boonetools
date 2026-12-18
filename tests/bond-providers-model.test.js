import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBondProvidersModel,
  classifyPayoutTarget,
  computeGini,
  computeHhi,
  filterBondProviders,
  solveNodeMajorityCoalition,
  sortBondProviders,
  sortOperatorFleets
} from '../src/lib/bond-providers/model.js';
import {
  buildBondHistoryOption,
  buildConcentrationCurveOption,
  normalizeBondHistoryPoints,
  sliceBondHistoryRange,
  summarizeBondHistoryWindow,
  summarizeTrailingBondingApr
} from '../src/lib/bond-providers/charts.js';
import {
  buildBondSources,
  buildConcentration,
  summarizeWalletSizes
} from '../src/lib/bond-providers/breakdown.js';
import { BRUNE_CONTRACT_ADDRESS } from '../src/lib/nodes/model.js';

const R = (rune) => String(Math.round(rune * 1e8));

function makeNode({
  node,
  status = 'Active',
  op,
  feeBps = 2000,
  awardRune = 1000,
  preflight = 'Ready',
  version = '3.21.6',
  providers = []
}) {
  const totalRune = providers.reduce((s, p) => s + p.bondRune, 0);
  return {
    node_address: node,
    status,
    node_operator_address: op,
    total_bond: R(totalRune),
    current_award: R(awardRune),
    version,
    preflight_status: { status: preflight },
    bond_providers: {
      node_operator_fee: String(feeBps),
      providers: providers.map((p) => ({
        bond_address: p.addr,
        bond: R(p.bondRune),
        ...(p.bps ? { bps: p.bps } : {}),
        ...(p.target ? { payout_target: p.target } : {})
      }))
    }
  };
}

function sampleSnapshot() {
  const whale1 = 'thor1whale100000000000000000000000000000001';
  const whale2 = 'thor1whale200000000000000000000000000000002';
  const op1 = 'thor1op100000000000000000000000000000000001';
  const op2 = 'thor1op200000000000000000000000000000000002';
  const opCold = 'thor1opcold00000000000000000000000000000001';
  const realCrossOp = 'thor1realcross00000000000000000000000000001';
  const fakeCrossOp = 'thor1fakecross00000000000000000000000000001';
  const retail = 'thor1retail00000000000000000000000000000001';
  const payoutDest = 'thor1payoutdest0000000000000000000000000001';

  return {
    as_of: '2026-12-08T01:00:00Z',
    lastblock: [{ chain: 'BTC', thorchain: 29000000 }],
    network: {
      rune_price_in_tor: '50000000', // $0.50
      effective_security_bond: R(4_000_000),
      vaults_liquidity_rune: R(3_500_000)
    },
    mimir: { MINIMUMBONDINRUNE: R(300_000) },
    nodes: [
      // Node 1: 100% direct solo operator (0% fee)
      makeNode({
        node: 'thor1node1',
        op: op1,
        feeBps: 0,
        awardRune: 1000,
        providers: [{ addr: op1, bondRune: 1_000_000 }]
      }),
      // Node 2: 100% fee node with separate cold wallet (inferred operator floor)
      makeNode({
        node: 'thor1node2',
        op: op2,
        feeBps: 10_000,
        awardRune: 1000,
        providers: [
          { addr: op2, bondRune: 100 },
          { addr: opCold, bondRune: 999_900 }
        ]
      }),
      // Node 3: Commercial white-label 20% fee node backed ≥99% by whale1 + bRUNE zero slot
      makeNode({
        node: 'thor1node3',
        op: op2,
        feeBps: 2000,
        awardRune: 2000,
        providers: [
          { addr: op2, bondRune: 100 },
          { addr: whale1, bondRune: 1_999_900, bps: 10000, target: 'shielded' },
          { addr: BRUNE_CONTRACT_ADDRESS, bondRune: 0 }
        ]
      }),
      // Node 4: Pooled 10% fee node with whale1, whale2, bRUNE, realCrossOp, fakeCrossOp, retail
      makeNode({
        node: 'thor1node4',
        op: op1,
        feeBps: 1000,
        awardRune: 1000,
        providers: [
          { addr: whale1, bondRune: 300_000 },
          { addr: whale2, bondRune: 200_000, bps: 5000, target: payoutDest },
          { addr: BRUNE_CONTRACT_ADDRESS, bondRune: 250_000 },
          { addr: realCrossOp, bondRune: 100_000 },
          { addr: fakeCrossOp, bondRune: 100_000 },
          { addr: retail, bondRune: 50_000, bps: 10000 }
        ]
      }),
      // Ready Standby node operated by realCrossOp (makes realCrossOp a genuine cross-node operator)
      makeNode({
        node: 'thor1standbyready',
        status: 'Standby',
        op: realCrossOp,
        feeBps: 1500,
        awardRune: 0,
        preflight: 'Ready',
        version: '3.21.6',
        providers: [{ addr: realCrossOp, bondRune: 400_000 }]
      }),
      // Abandoned tiny standby node operated by fakeCrossOp (must be excluded from real cross-op floor)
      makeNode({
        node: 'thor1standbyfake',
        status: 'Standby',
        op: fakeCrossOp,
        feeBps: 2000,
        awardRune: 0,
        preflight: 'Standby',
        version: '1.120.2',
        providers: [{ addr: fakeCrossOp, bondRune: 5 }]
      }),
      // Legacy empty-provider Whitelisted node (must attribute bond to node_operator_address)
      {
        node_address: 'thor1legacywl',
        status: 'Whitelisted',
        node_operator_address: op1,
        total_bond: R(500),
        current_award: '0',
        version: '0.0.0',
        preflight_status: { status: 'Whitelisted' },
        bond_providers: { node_operator_fee: '0', providers: [] }
      },
      // Unknown 0-bond placeholder (must be ignored)
      {
        node_address: '',
        status: 'Unknown',
        total_bond: '0',
        bond_providers: { node_operator_fee: '0', providers: null }
      }
    ]
  };
}

test('operator 3-layer bond floor separates direct, real cross-op, ≥99.99% fee, and false-positive cross-ops', () => {
  const model = buildBondProvidersModel(sampleSnapshot(), { scope: 'active' });

  assert.equal(model.summary.nodeCount, 4);
  assert.equal(model.summary.totalBondRune, 5_000_000);
  assert.equal(model.summary.totalBondUsd, 2_500_000);
  assert.equal(model.summary.whitelistedZeroCount, 1);

  // Layer 1: direct node_operator_address = 1,000,000 (node1) + 100 (node2) + 100 (node3) = 1,000,200
  assert.equal(model.operatorLayers.directOpRune, 1_000_200);
  assert.ok(Math.abs(model.operatorLayers.directOpPct - 20.004) < 1e-6);

  // Layer 2: + realCrossOp (100,000 on node4), excluding fakeCrossOp (100,000 on node4)
  assert.equal(model.operatorLayers.realCrossOpRune, 100_000);
  assert.equal(model.operatorLayers.falsePositiveCrossOpRune, 100_000);
  assert.equal(model.operatorLayers.falsePositiveCrossOpCount, 1);

  // Layer 3: + highFeeNonOp (999,900 opCold on 100%-fee node2)
  assert.equal(model.operatorLayers.highFeeNonOpRune, 999_900);
  assert.equal(model.operatorLayers.inferredFloorRune, 2_100_100);
  assert.ok(Math.abs(model.operatorLayers.inferredFloorPct - 42.002) < 1e-6);

  // All-bonded scope attributes the 500 RUNE legacy empty-provider node to op1
  const allModel = buildBondProvidersModel(sampleSnapshot(), { scope: 'all' });
  assert.equal(allModel.summary.nodeCount, 7);
  assert.equal(allModel.summary.totalBondRune, 5_400_505);
  assert.equal(allModel.operatorLayers.directOpRune, 1_400_705);
});

test('current-churn reward split applies ThorNode fee-first then pro-rata mechanics accurately', () => {
  const model = buildBondProvidersModel(sampleSnapshot(), { scope: 'active' });

  // Node1: 1000 award, 0% fee -> 0 fee cut, 1000 op own pro-rata
  // Node2: 1000 award, 100% fee -> 1000 fee cut, 0 remaining
  // Node3: 2000 award, 20% fee -> 400 fee cut, 1600 remaining (op2 gets 0.08, whale1 gets 1599.92)
  // Node4: 1000 award, 10% fee -> 100 fee cut, 900 remaining (all external)
  assert.equal(model.rewardSplit.totalCurrentAwardRune, 5000);
  assert.equal(model.rewardSplit.operatorFeeCutRune, 1500);
  assert.ok(Math.abs(model.rewardSplit.operatorOwnProRataRune - 1000.08) < 1e-6);
  assert.ok(Math.abs(model.rewardSplit.combinedDirectOpRune - 2500.08) < 1e-6);
  assert.ok(Math.abs(model.rewardSplit.externalNetRune - 2499.92) < 1e-6);
  assert.ok(model.rewardSplit.revenueToCapitalRatio > 2.4 && model.rewardSplit.revenueToCapitalRatio < 2.6);
});

test('concentration metrics, Gini/HHI, and bRUNE spotlight compute accurately for incl. and excl. bRUNE', () => {
  assert.equal(computeGini([100, 100, 100, 100]), 0);
  assert.ok(computeGini([1, 1, 1, 1000]) > 0.7);
  assert.equal(computeHhi([50, 50]).hhi, 5000);
  assert.equal(computeHhi([50, 50]).effectiveN, 2);

  const incl = buildBondProvidersModel(sampleSnapshot(), { scope: 'active', excludeBrune: false });
  const excl = buildBondProvidersModel(sampleSnapshot(), { scope: 'active', excludeBrune: true });

  // whale1 = 2,299,900 (46%), op1 = 1,000,000 (20%), opCold = 999,900 (20%) -> Top 2 = 66%, Top 3 = 86%
  assert.equal(incl.concentration.bpsFor50OfTotal, 2);
  assert.equal(incl.concentration.bpsFor667OfTotal, 3);
  assert.equal(excl.concentrationNoBrune.count, incl.concentrationAll.count - 1);
  assert.equal(incl.bruneSpotlight.activeBondRune, 250_000);
  assert.equal(incl.bruneSpotlight.activeNodeCount, 1);
  assert.equal(incl.bruneSpotlight.whitelistedZeroActive, 1);
  assert.equal(incl.bruneSpotlight.maxHostSharePct, 25);
});

test('exact node-majority coalition solver finds global minimum BPs across 1/3, 1/2, and 2/3 thresholds', () => {
  // Build 6 active nodes:
  // A controls >50% on nodes 0, 1, 2 (3 nodes for 1 BP!)
  // B + C cooperate to control >50% on nodes 3, 4 (30% + 30% each -> 2 nodes for 2 BPs)
  // D alone controls >50% on node 5 (1 node for 1 BP)
  const nodes = [
    { totalBondE8: 100, fundedProviders: [{ bondAddress: 'A', bondE8: 60, isOwnOperator: false }, { bondAddress: 'X1', bondE8: 40, isOwnOperator: false }] },
    { totalBondE8: 100, fundedProviders: [{ bondAddress: 'A', bondE8: 60, isOwnOperator: false }, { bondAddress: 'X2', bondE8: 40, isOwnOperator: false }] },
    { totalBondE8: 100, fundedProviders: [{ bondAddress: 'A', bondE8: 60, isOwnOperator: false }, { bondAddress: 'X3', bondE8: 40, isOwnOperator: false }] },
    { totalBondE8: 100, fundedProviders: [{ bondAddress: 'B', bondE8: 30, isOwnOperator: false }, { bondAddress: 'C', bondE8: 30, isOwnOperator: false }, { bondAddress: 'X4', bondE8: 40, isOwnOperator: false }] },
    { totalBondE8: 100, fundedProviders: [{ bondAddress: 'B', bondE8: 30, isOwnOperator: false }, { bondAddress: 'C', bondE8: 30, isOwnOperator: false }, { bondAddress: 'X5', bondE8: 40, isOwnOperator: false }] },
    { totalBondE8: 100, fundedProviders: [{ bondAddress: 'D', bondE8: 60, isOwnOperator: false }, { bondAddress: 'X6', bondE8: 40, isOwnOperator: false }] }
  ];
  const res = solveNodeMajorityCoalition(nodes);
  assert.equal(res.exact, true);
  // >1/3 of 6 = 3 nodes -> A alone (1 BP) covers 3 nodes
  assert.equal(res.thresholds.oneThird.minBps, 1);
  assert.equal(res.thresholds.oneThird.coveredNodes, 3);
  // >1/2 of 6 = 4 nodes -> A + D (2 BPs) cover 4 nodes!
  assert.equal(res.thresholds.half.minBps, 2);
  // >=2/3 of 6 = 4 nodes -> A + D (2 BPs)
  assert.equal(res.thresholds.twoThirds.minBps, 2);
});

test('auto-payout classification, filtering, sorting, and ECharts option readability contracts', () => {
  assert.equal(classifyPayoutTarget('', 'thor1abc'), 'self');
  assert.equal(classifyPayoutTarget('thor1abc', 'thor1abc'), 'self');
  assert.equal(classifyPayoutTarget('thor1payoutdest0000000000000000000000000001', 'thor1abc'), 'address');
  assert.equal(classifyPayoutTarget('shielded', 'thor1abc'), 'thorname');

  const model = buildBondProvidersModel(sampleSnapshot(), { scope: 'active' });
  assert.equal(model.autoPayoutSummary.positionCount, 3);
  assert.equal(model.autoPayoutSummary.fullSweepCount, 2);
  assert.equal(model.autoPayoutSummary.partialCount, 1);
  assert.equal(model.autoPayoutSummary.targets.thorname.count, 1);
  assert.equal(model.autoPayoutSummary.targets.address.count, 1);
  assert.equal(model.autoPayoutSummary.targets.self.count, 1);
  assert.equal(model.autoPayoutSummary.thornames[0].name, 'shielded');

  // Effective routed weight = 1,999,900 * 1.0 + 200,000 * 0.5 + 50,000 * 1.0 = 2,149,900
  assert.equal(model.autoPayoutSummary.effectiveWeightRune, 2_149_900);

  // Filters & sorting
  assert.equal(filterBondProviders(model.providers, { quickFilter: 'brune' }).length, 1);
  assert.equal(filterBondProviders(model.providers, { quickFilter: 'white-label' }).length, 1);
  assert.equal(filterBondProviders(model.providers, { search: 'shielded' }).length, 1);
  const byNodes = sortBondProviders(model.providers, 'scopedNodeCount', 'desc');
  assert.equal(byNodes[0].scopedNodeCount, 2);
  const opsByFee = sortOperatorFleets(model.operatorFleets, 'wAvgFeePct', 'desc');
  assert.ok(opsByFee[0].wAvgFeePct >= opsByFee.at(-1).wAvgFeePct);

  // ECharts options respect DESIGN.md font floors and disable animation
  const curveOpt = buildConcentrationCurveOption(buildConcentration(model.providers));
  assert.equal(curveOpt.animation, false);
  assert.equal(curveOpt.series.length, 1);
  assert.equal(Array.isArray(curveOpt.yAxis), false);
  assert.ok(curveOpt.xAxis.axisLabel.fontSize >= 11);
  assert.ok(curveOpt.yAxis.axisLabel.fontSize >= 11);
  assert.ok(curveOpt.tooltip.textStyle.fontSize >= 12);
  assert.match(curveOpt.tooltip.formatter([{ dataIndex: 0 }]), /THE LARGEST ADDRESS/);
});

test('bond sources split every RUNE into exactly one owner group', () => {
  const sources = buildBondSources([
    { scopedBondRune: 500, isBrune: true },
    { scopedBondRune: 300, ownOpScopedBondRune: 300 },
    { scopedBondRune: 400, ownOpScopedBondRune: 100, highFeeNonOpScopedBondRune: 50 },
    { scopedBondRune: 600, highFeeNonOpScopedBondRune: 600 },
    { scopedBondRune: 200 },
    { scopedBondRune: 0, ownOpScopedBondRune: 0 }
  ]);
  const byId = Object.fromEntries(sources.groups.map((g) => [g.id, g]));
  assert.equal(sources.totalRune, 2000);
  assert.equal(byId.operator.bondRune, 400);
  assert.equal(byId['probable-operator'].bondRune, 650);
  assert.equal(byId.brune.bondRune, 500);
  assert.equal(byId.provider.bondRune, 450);
  assert.equal(byId.operator.addressCount, 2);
  assert.equal(byId['probable-operator'].addressCount, 2);
  assert.equal(byId.provider.addressCount, 2);
  assert.equal(sources.groups.reduce((s, g) => s + g.sharePct, 0), 100);

  const live = buildBondSources(buildBondProvidersModel(sampleSnapshot(), { scope: 'active' }).providers);
  assert.ok(Math.abs(live.groups.reduce((s, g) => s + g.bondRune, 0) - live.totalRune) < 1e-6);
});

test('concentration ranks addresses and finds the fewest holding a third, half and two thirds', () => {
  const providers = [
    { scopedBondRune: 10 },
    { scopedBondRune: 40, isBrune: true },
    { scopedBondRune: 30 },
    { scopedBondRune: 20 }
  ];
  const all = buildConcentration(providers);
  assert.deepEqual(all.points.map((p) => p.cumulativePct), [40, 70, 90, 100]);
  assert.deepEqual(all.marks.map((m) => m.rank), [1, 2, 2]);
  assert.equal(all.top10Pct, 100);
  assert.equal(all.smallerHalfCount, 2);
  assert.equal(Math.round(all.smallerHalfPct), 30);

  const withoutContract = buildConcentration(providers, { excludeBrune: true });
  assert.equal(withoutContract.addressCount, 3);
  assert.equal(withoutContract.totalRune, 60);
  assert.deepEqual(withoutContract.marks.map((m) => m.rank), [1, 1, 2]);

  // An address holding exactly half counts as reaching half.
  assert.equal(buildConcentration([{ scopedBondRune: 5 }, { scopedBondRune: 5 }]).marks[1].rank, 1);
  assert.deepEqual(buildConcentration([]).marks.map((m) => m.rank), [null, null, null]);
});

test('wallet size summary folds the large and small tiers', () => {
  const model = buildBondProvidersModel(sampleSnapshot(), { scope: 'active' });
  const summary = summarizeWalletSizes(model.walletSizeTiers);
  const large = model.walletSizeTiers.filter((t) => t.min >= 1_000_000);
  assert.equal(summary.large.addressCount, large.reduce((s, t) => s + t.bpCount, 0));
  assert.equal(summary.large.bondPct, large.reduce((s, t) => s + t.bondSharePct, 0));
  assert.ok(summary.maxBondPct >= summary.large.bondPct / 2);
  assert.ok(summary.small.addressCount >= 0);
});

test('known BP labels tag Treasury in role and match search queries', () => {
  const treasuryAddr = 'thor1lhufh0mwasa0lk9udppdegmvnkgqt08f0m9p5g';
  const snap = sampleSnapshot();
  snap.nodes.push({
    node_address: 'thor1nodetreasury00000000000000000000000000',
    status: 'Active',
    node_operator_address: 'thor1optreasury0000000000000000000000000000',
    total_bond: String(Math.round(2_425_000 * 1e8)),
    current_award: String(Math.round(100_000 * 1e8)),
    bond_providers: {
      node_operator_fee: '1000',
      providers: [
        { bond_address: treasuryAddr, bond: String(Math.round(2_425_000 * 1e8)) }
      ]
    }
  });
  const model = buildBondProvidersModel(snap, { scope: 'active' });
  const treasuryBp = model.providers.find((bp) => bp.address === treasuryAddr);
  assert.equal(treasuryBp?.knownLabel, 'Treasury');
  assert.equal(treasuryBp?.roleTag, 'TREASURY');
  const regularBp = model.providers.find((bp) => bp.address === 'thor1retail00000000000000000000000000000001');
  assert.equal(regularBp?.roleTag, '');
  const matches = filterBondProviders(model.providers, { search: 'treasury' });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].address, treasuryAddr);
});

test('bond history normalizer, range slicer, and dual-axis chart builder track Total and Active bond without interpolating gaps', () => {
  const sampleRaw = [
    { day: '2025-12-12', totalBondRune: 92_000_000, activeBondRune: null, runePriceUsd: 0.6 },
    { day: '2026-04-14', totalBondRune: 95_000_000, activeBondRune: null, runePriceUsd: 0.4 },
    { day: '2026-04-15', totalBondRune: 96_000_000, activeBondRune: 80_000_000, runePriceUsd: 0.5 },
    { day: '2026-04-16', totalBondRune: null, activeBondRune: null, runePriceUsd: 0.5 },
    { day: '2026-12-10', totalBondRune: 99_500_000, activeBondRune: 88_000_000, runePriceUsd: 0.45 },
    { day: '2026-12-11', totalBondRune: 100_000_000, activeBondRune: 87_000_000, runePriceUsd: 0.44, partial: true }
  ];

  // Active mode trims pre-Apr 15 nulls, preserves interior gap, updates live day.
  const activePoints = normalizeBondHistoryPoints(sampleRaw, {
    mode: 'active',
    liveBondRune: 87_500_000,
    liveRunePriceUsd: 0.46,
    liveDay: '2026-12-11'
  });
  assert.deepEqual(activePoints.map((p) => p.day), ['2026-04-15', '2026-04-16', '2026-12-10', '2026-12-11']);
  assert.equal(activePoints[1].bondRune, null);
  assert.equal(activePoints[1].bondUsd, null);
  assert.equal(activePoints[0].bondUsd, 40_000_000);
  assert.equal(activePoints[3].bondRune, 87_500_000);
  assert.equal(activePoints[3].bondUsd, 40_250_000);
  assert.equal(activePoints[3].partial, true);

  // Total mode keeps full 1Y+ history back to 2025-12-12 and updates live total bond.
  const totalPoints = normalizeBondHistoryPoints(sampleRaw, {
    mode: 'total',
    liveBondRune: 100_400_000,
    liveRunePriceUsd: 0.46,
    liveDay: '2026-12-11'
  });
  assert.equal(totalPoints[0].day, '2025-12-12');
  assert.equal(totalPoints[0].bondRune, 92_000_000);
  assert.equal(totalPoints.at(-1).bondRune, 100_400_000);

  const slice1yActive = sliceBondHistoryRange(activePoints, '1y');
  assert.equal(slice1yActive.observedDays, 3);
  assert.equal(slice1yActive.startDay, '2026-04-15');
  assert.equal(slice1yActive.endDay, '2026-12-11');
  assert.ok(Math.abs(slice1yActive.deltaRunePct - 9.375) < 1e-6);

  const slice1yTotal = sliceBondHistoryRange(totalPoints, '1y');
  assert.equal(slice1yTotal.startDay, '2025-12-12');
  assert.equal(slice1yTotal.observedDays, 5);

  const slice30d = sliceBondHistoryRange(activePoints, '30d');
  assert.deepEqual(slice30d.points.map((p) => p.day), ['2026-12-10', '2026-12-11']);

  const totalOption = buildBondHistoryOption(slice1yTotal.points, { mode: 'total', showRune: true, showUsd: true });
  assert.equal(totalOption.animation, false);
  assert.equal(totalOption.yAxis.length, 2);
  assert.equal(totalOption.series.length, 2);
  assert.equal(totalOption.series[0].id, 'bondRune');
  assert.equal(totalOption.series[0].connectNulls, false);
  assert.equal(totalOption.series[1].id, 'bondUsd');
  assert.equal(totalOption.series[1].yAxisIndex, 1);

  const totalTooltipHtml = totalOption.tooltip.formatter([{ dataIndex: 5 }]);
  assert.match(totalTooltipHtml, /TOTAL BOND \(RUNE\): 100,400,000/);
  assert.match(totalTooltipHtml, /TOTAL BOND \(USD\): \$46,184,000/);
  assert.match(totalTooltipHtml, /RUNE PRICE: \$0\.4600/);

  const activeOption = buildBondHistoryOption(slice1yActive.points, { mode: 'active', showRune: true, showUsd: true });
  const activeTooltipHtml = activeOption.tooltip.formatter([{ dataIndex: 3 }]);
  assert.match(activeTooltipHtml, /ACTIVE BOND \(RUNE\): 87,500,000/);
  assert.match(activeTooltipHtml, /ACTIVE BOND \(USD\): \$40,250,000/);

  const usdOnly = buildBondHistoryOption(slice1yActive.points, { mode: 'active', showRune: false, showUsd: true });
  assert.equal(usdOnly.series.length, 1);
  assert.equal(usdOnly.series[0].id, 'bondUsd');
  assert.equal(usdOnly.yAxis[0].show, false);
  assert.equal(usdOnly.yAxis[1].show, true);

  // Zoom window configures inside dataZoom + drag-zoom toolbox, rescales Y axes to visible slice, and updates stats.
  assert.equal(totalOption.toolbox.show, true);
  assert.equal(totalOption.dataZoom.length, 1);
  assert.equal(totalOption.dataZoom[0].startValue, 0);
  assert.equal(totalOption.dataZoom[0].endValue, slice1yTotal.points.length - 1);

  const zoomedWindow = { startDay: '2026-12-10', endDay: '2026-12-11' };
  const zoomedOption = buildBondHistoryOption(slice1yTotal.points, {
    mode: 'total',
    showRune: true,
    showUsd: true,
    window: zoomedWindow
  });
  assert.equal(zoomedOption.dataZoom[0].startValue, 4);
  assert.equal(zoomedOption.dataZoom[0].endValue, 5);
  assert.ok(zoomedOption.yAxis[0].min > totalOption.yAxis[0].min, 'zoomed RUNE y-axis tightens to visible window');
  const zoomedTooltipHtml = zoomedOption.tooltip.formatter([{ axisValue: '2026-12-10', dataIndex: 0 }]);
  assert.match(zoomedTooltipHtml, /Dec 10, 26/);
  assert.match(zoomedTooltipHtml, /TOTAL BOND \(RUNE\): 99,500,000/);

  const zoomedStats = summarizeBondHistoryWindow(slice1yTotal.points, zoomedWindow);
  assert.equal(zoomedStats.startDay, '2026-12-10');
  assert.equal(zoomedStats.endDay, '2026-12-11');
  assert.equal(zoomedStats.observedDays, 2);
  assert.ok(Math.abs(zoomedStats.deltaRunePct - ((100_400_000 - 99_500_000) / 99_500_000) * 100) < 1e-6);

  // Trailing 30d APR averages completed days only, skipping partial today and null APR rows.
  const aprPoints = [
    { day: '2026-11-10', bondingApr: 10, bondingEarningsRune: 100_000, runePriceUsd: 0.5 },
    { day: '2026-11-11', bondingApr: null, bondingEarningsRune: 0, runePriceUsd: 0.5 },
    { day: '2026-11-12', bondingApr: 20, bondingEarningsRune: 200_000, runePriceUsd: 0.5 },
    { day: '2026-11-13', bondingApr: 30, bondingEarningsRune: 300_000, runePriceUsd: 0.5 },
    { day: '2026-11-14', bondingApr: 999, bondingEarningsRune: 10_000, runePriceUsd: 0.5, partial: true }
  ];
  const apr2d = summarizeTrailingBondingApr(aprPoints, 2);
  assert.equal(apr2d.days, 2);
  assert.equal(apr2d.startDay, '2026-11-12');
  assert.equal(apr2d.endDay, '2026-11-13');
  assert.equal(apr2d.meanAprPct, 25);
  assert.equal(apr2d.minAprPct, 20);
  assert.equal(apr2d.maxAprPct, 30);
  assert.equal(apr2d.earningsRune, 500_000);
  assert.equal(apr2d.earningsUsd, 250_000);
});
