import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { compile, parse } from 'svelte/compiler';
import { render } from 'svelte/server';
import * as bondHistory from '../src/lib/position-tracker/bond-history.js';
import {
  buildBondHistoryChartModel,
  formatChurnBarLabel,
  resolveBondHistoryZoomRange,
  selectBarLabelIndices,
  sliceBondHistoryChartModel
} from '../src/lib/position-tracker/bond-history-chart.js';
import { buildBondRows, churnEstimateInput, formatThorfolioChurnStatus } from '../src/lib/position-tracker/model.js';
import { estimateCurrentChurnYields } from '../src/lib/bond-tracker/apy.js';
import { createBondRewardLoader, currentChurnRewardFraction, heightCheckedFetch } from '../src/lib/position-tracker/bond-rewards.js';
import { calculateAPY } from '../src/lib/utils/calculations.js';

async function renderPanel(name, props) {
  const sourceUrl = new URL(`../src/lib/position-tracker/${name}.svelte`, import.meta.url);
  const source = await readFile(sourceUrl, 'utf8');
  const { js } = compile(source, { generate: 'server', filename: sourceUrl.pathname });
  const code = js.code.replace(/from (['"])([^'"]+)\1/g, (_match, quote, specifier) => {
    const resolved = specifier.startsWith('.') ? new URL(specifier, sourceUrl).href : import.meta.resolve(specifier);
    return `from ${quote}${resolved}${quote}`;
  });
  const { default: Component } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  return render(Component, { props }).body;
}

const rows = [
  { key: 'a:node1', address: 'thor1providerA', nodeAddress: 'thor1node1', bond: 1000, pendingReward: 10, apr: 0.1, apy: calculateAPY(0.1), operatorFee: 0.1, status: 'Active' },
  { key: 'b:node1', address: 'thor1providerB', nodeAddress: 'thor1node1', bond: 500, pendingReward: 5, apr: 0.2, apy: calculateAPY(0.2), operatorFee: 0.1, status: 'Active' },
  { key: 'b:node2', address: 'thor1providerB', nodeAddress: 'thor1node2', bond: 500, pendingReward: 3, apr: 0.3, apy: calculateAPY(0.3), operatorFee: 0.15, status: 'Standby' }
];
const history = [
  { runeStack: 1000e8, bondChange: 0, reward: 0, runePrice: 2 },
  { runeStack: 1520e8, bondChange: 500e8, reward: 20e8, runePrice: 3 },
  { runeStack: 1440e8, bondChange: -100e8, reward: 20e8, runePrice: 4 }
];

test('Node Bonds starts collapsed and exposes its table when expanded', async () => {
  const props = { rows, hasThor: true, loadedOnce: true };
  const collapsed = await renderPanel('BondPanel', props);
  assert.match(collapsed, /aria-expanded="false"/);
  assert.doesNotMatch(collapsed, /<table\b/);
  assert.match(collapsed, /bond to node/);
  const expanded = await renderPanel('BondPanel', { ...props, expanded: true });
  assert.match(expanded, /aria-expanded="true"/);
  assert.match(expanded, /<table\b/);
  assert.match(expanded, /thor1node1/);
});

test('node details preserve fractional operator fees and a measured zero APY', async () => {
  const html = await renderPanel('BondPanel', {
    rows: [{ ...rows[0], operatorFee: 0.105, apy: 0 }], hasThor: true, loadedOnce: true, expanded: true
  });
  assert.match(html, /10\.5%/);
  assert.match(html, />0\.0%<\/td>/);
});

test('combined APY matches Bond Tracker annualization of total awards and principal', () => {
  const churnState = { lastChurnHeight: 100, nextChurnHeight: 43300, currentHeight: 21700, secondsPerBlock: 6 };
  const nodes = [20, 200].map((award, index) => ({
    node_address: `node${index}`, status: 'Active', current_award: String(award * 1e8),
    bond_providers: { node_operator_fee: '1000', providers: [{ bond_address: 'provider', bond: String(100000e8) }] }
  }));
  const liveRows = buildBondRows({ nodes, addresses: ['provider'], churnState,
    bondRewardContext: { lastChurnHeight: 100, currentBondRewardRune: '22000000000', carryoverBondRewardRune: '0' }
  });
  const expected = estimateCurrentChurnYields({ principal: 200000, reward: 198, ...churnEstimateInput(churnState) }).apy;
  const summary = bondHistory.summarizeBondMetrics(liveRows, []);
  assert.ok(Math.abs(summary.apy - expected) < 1e-10, `combined APY ${summary.apy} differs from classic ${expected}`);
  assert.ok(Math.abs(summary.annualRewardRune - expected * 200000) < 1e-5);
});

test('Bond History retains a refresh action beside its chart', async () => {
  const source = await readFile(new URL('../src/lib/position-tracker/BondHistory.svelte', import.meta.url), 'utf8');
  const ast = parse(source);
  let found = false;
  function visit(node, inActions = false) {
    const actions = inActions || node.attributes?.some((attribute) => attribute.name === 'class'
      && attribute.value?.some((part) => part.type === 'Text' && part.data.split(/\s+/).includes('block-actions')));
    if (actions && node.type === 'Element' && node.name === 'button'
      && /refresh/i.test(source.slice(node.start, node.end))) found = true;
    for (const child of node.children || []) visit(child, actions);
  }
  visit(ast.html);
  assert.ok(found, 'chart refresh must be reachable without scrolling to the page header');
});

test('bond summary compounds bond-weighted APR and counts unique nodes', () => {
  assert.equal(typeof bondHistory.summarizeBondMetrics, 'function');
  const summary = bondHistory.summarizeBondMetrics(rows, history);
  assert.equal(summary.bondRune, 2000);
  assert.equal(summary.pendingRewardRune, 18);
  const expectedApy = Math.pow(1 + 0.175 / 365, 365) - 1;
  assert.equal(summary.apr, 0.175);
  assert.equal(summary.apy, expectedApy);
  assert.equal(summary.annualRewardRune, 2000 * expectedApy);
  assert.equal(summary.nodeCount, 2, 'two tracked providers can share one node');
  assert.equal(summary.totalRewardsRune, 40, 'deposits are not earnings');
  assert.equal(summary.totalRewardsUsd, 140, 'value rewards at their own churn price');
  assert.equal(summary.netBondChangeRune, 400);
  assert.equal(summary.rewardPercent, 4);
});

test('single-node and empty summaries retain usable fee and zero states', () => {
  assert.equal(typeof bondHistory.summarizeBondMetrics, 'function');
  const single = bondHistory.summarizeBondMetrics(rows.slice(0, 2), []);
  assert.equal(single.nodeCount, 1);
  assert.equal(single.nodeFee, 0.1);
  const empty = bondHistory.summarizeBondMetrics([], []);
  for (const field of ['bondRune', 'pendingRewardRune', 'apy', 'annualRewardRune', 'nodeCount', 'totalRewardsRune', 'totalRewardsUsd', 'netBondChangeRune']) {
    assert.equal(empty[field], 0, field);
  }
});

test('Bond tab restores all eight tracker metric cards above the history plot', async () => {
  const html = await renderPanel('BondMetrics', {
    rows, history, loaded: true, loadedOnce: true, runePriceUsd: 2,
    money: (value) => `$${value}`, nextChurnIn: '2d', churnHalted: true
  });
  for (const label of ['bond ᚱ', 'next award ᚱ', 'total earned ᚱ', 'net bond/unbond', 'apy', 'rune price', 'next churn', 'nodes']) {
    assert.ok(html.toLowerCase().includes(label), `missing ${label}`);
  }
  assert.match(html, /19\.12%/);
  assert.match(html.toLowerCase(), /halted/);
});

test('Thorfolio churn card and header show overdue state and elapsed overdue duration', async () => {
  const start = 1_700_000_000;
  const end = start + (3 * 86_400);
  const state = { lastChurnTimestamp: start, nextChurnTimestamp: end, isHalted: true };

  const upcoming = formatThorfolioChurnStatus(state, end - 7_200);
  assert.equal(upcoming.overdue, false);
  assert.equal(upcoming.nextChurnIn, '2h');
  assert.equal(upcoming.overdueText, '');

  const dueNow = formatThorfolioChurnStatus(state, end);
  assert.equal(dueNow.overdue, false);
  assert.equal(dueNow.nextChurnIn, 'Now!');

  const justOverdue = formatThorfolioChurnStatus(state, end + 42);
  assert.equal(justOverdue.overdue, true);
  assert.equal(justOverdue.nextChurnIn, 'Overdue');
  assert.equal(justOverdue.overdueText, '42s');

  const multiDay = formatThorfolioChurnStatus(state, end + (10 * 86_400) + (17 * 3_600) + (29 * 60));
  assert.equal(multiDay.overdue, true);
  assert.equal(multiDay.nextChurnIn, 'Overdue');
  assert.equal(multiDay.overdueText, '10d 17h 29m');
  assert.equal(multiDay.progress, 1);

  const metricsHtml = await renderPanel('BondMetrics', {
    rows, history, loaded: true, loadedOnce: true, runePriceUsd: 2,
    money: (value) => `$${value}`,
    nextChurnIn: multiDay.nextChurnIn,
    churnOverdue: multiDay.overdue,
    churnOverdueText: multiDay.overdueText,
    churnHalted: multiDay.halted,
    churnProgress: multiDay.progress
  });
  assert.match(metricsHtml, />Overdue<\/strong>/);
  assert.match(metricsHtml, /by 10d 17h 29m/);
  assert.match(metricsHtml, />HALTED</);

  const panelHtml = await renderPanel('BondPanel', {
    rows, hasThor: true, loadedOnce: true,
    nextChurnIn: multiDay.nextChurnIn,
    churnOverdue: multiDay.overdue,
    churnOverdueText: multiDay.overdueText,
    churnHalted: multiDay.halted
  });
  assert.match(panelHtml, /\[churning halted · overdue 10d 17h 29m\]/);

  // Midgard rolls nextChurnHeight forward in 720-block retry steps once a scheduled churn is missed.
  // Overdue duration must track the missed scheduled target (lastChurnHeight + churnIntervalBlocks),
  // not count down to the next retry window.
  const retryRolloverState = {
    isHalted: true,
    lastChurnHeight: 29_125_592,
    lastChurnTimestamp: start,
    churnIntervalBlocks: 43_200,
    currentHeight: 29_326_781,
    nextChurnHeight: 29_327_192,
    nextChurnTimestamp: start + (201_600 * 6),
    secondsPerBlock: 6
  };
  const retryNow = start + (201_189 * 6);
  const retryOverdue = formatThorfolioChurnStatus(retryRolloverState, retryNow);
  assert.equal(retryOverdue.overdue, true);
  assert.equal(retryOverdue.nextChurnIn, 'Overdue');
  assert.equal(retryOverdue.overdueText, '10d 23h 18m');
  assert.equal(retryOverdue.progress, 1);

  // Earlier forced churn target (< lastChurnHeight + churnIntervalBlocks) stays on the earlier target.
  const forcedEarlierState = {
    isHalted: false,
    lastChurnHeight: 29_125_592,
    lastChurnTimestamp: start,
    churnIntervalBlocks: 43_200,
    currentHeight: 29_135_592,
    nextChurnHeight: 29_145_592,
    nextChurnTimestamp: start + (20_000 * 6),
    secondsPerBlock: 6
  };
  const forcedUpcoming = formatThorfolioChurnStatus(forcedEarlierState, start + (10_000 * 6));
  assert.equal(forcedUpcoming.overdue, false);
  assert.equal(forcedUpcoming.nextChurnIn, '16h 40m');
});

test('Thorfolio excludes carried-over bond rewards from yield but preserves the full pending award', () => {
  const churnState = { lastChurnHeight: 100, nextChurnHeight: 43300, currentHeight: 21700, secondsPerBlock: 6 };
  const nodes = [{
    node_address: 'node', status: 'Active', current_award: String(1000e8),
    bond_providers: { node_operator_fee: '1000', providers: [{ bond_address: 'provider', bond: String(100000e8) }] }
  }];
  const [row] = buildBondRows({ nodes, addresses: ['provider'], churnState,
    bondRewardContext: { lastChurnHeight: 100, currentBondRewardRune: '100000000000', carryoverBondRewardRune: '80000000000' }
  });
  const expected = estimateCurrentChurnYields({ principal: 100000, reward: 180, ...churnEstimateInput(churnState) });
  assert.equal(row.pendingReward, 900);
  assert.ok(Math.abs(row.apr - expected.apr) < 1e-10, 'APR must annualize only newly accrued rewards');
  assert.ok(Math.abs(row.apy - expected.apy) < 1e-10, 'APY must exclude the 80% carried-over pool balance');
});


test('reward fraction rejects missing, malformed and mismatched baselines and supports zero fresh income', () => {
  const state = { lastChurnHeight: 100 };
  const valid = { lastChurnHeight: 100, currentBondRewardRune: '1000', carryoverBondRewardRune: '800' };
  assert.equal(currentChurnRewardFraction(valid, state), 0.2);
  for (const context of [null, { ...valid, lastChurnHeight: 99 }, { ...valid, currentBondRewardRune: null },
    { ...valid, carryoverBondRewardRune: '-1' }, { ...valid, carryoverBondRewardRune: 'NaN' }, { ...valid, currentBondRewardRune: '700' }]) {
    assert.equal(currentChurnRewardFraction(context, state), null);
  }
  assert.equal(currentChurnRewardFraction({ ...valid, currentBondRewardRune: '800' }, state), 0);
  assert.equal(currentChurnRewardFraction({ ...valid, currentBondRewardRune: '0', carryoverBondRewardRune: '0' }, state), 0);
});

test('carryover exclusion separates uncompounded operator fees from bond APY while retaining full pending awards', async () => {
  const churnState = { lastChurnHeight: 100, nextChurnHeight: 43300, currentHeight: 21700, secondsPerBlock: 6 };
  const nodes = [{ node_address: 'node', node_operator_address: 'operator', status: 'Active', current_award: String(1000e8),
    bond_providers: { node_operator_fee: '1000', providers: [
      { bond_address: 'operator', bond: String(10000e8) }, { bond_address: 'provider', bond: String(90000e8) }
    ] } }];
  const input = { nodes, addresses: ['operator', 'provider'], runePriceUsd: 2, churnState };
  const corrected = buildBondRows({ ...input, bondRewardContext: {
    lastChurnHeight: 100, currentBondRewardRune: '1000', carryoverBondRewardRune: '800'
  } });
  const operator = corrected.find((row) => row.isOperator);
  const provider = corrected.find((row) => !row.isOperator);
  // Operator still gets full pending award (90 bond + 100 fee = 190 RUNE),
  // but APY measures only bond capital (90 * 0.2 = 18 RUNE on 10,000 bond),
  // matching a regular bond provider's rate on the same node.
  assert.equal(operator.pendingReward, 190);
  assert.equal(operator.pendingBondReward, 90);
  assert.equal(operator.pendingOperatorFee, 100);
  const expectedBondYield = estimateCurrentChurnYields({ principal: 10000, reward: 18, ...churnEstimateInput(churnState) });
  assert.ok(Math.abs(operator.apy - expectedBondYield.apy) < 1e-10);
  assert.ok(Math.abs(operator.apy - provider.apy) < 1e-10, 'operator and provider bond APY match on the same node');
  const expectedAnnualOpFeeRune = 20 * ((365 * 86400) / expectedBondYield.effectivePeriodSeconds);
  assert.ok(Math.abs(operator.annualOperatorFeeRune - expectedAnnualOpFeeRune) < 1e-8);
  assert.equal(provider.annualOperatorFeeRune, 0);

  const summaryWithOp = bondHistory.summarizeBondMetrics(corrected, []);
  assert.ok(Math.abs(summaryWithOp.apy - expectedBondYield.apy) < 1e-10);
  assert.ok(Math.abs(summaryWithOp.annualOperatorFeeRune - expectedAnnualOpFeeRune) < 1e-8);
  assert.equal(summaryWithOp.pendingOperatorFeeRune, 100);

  const html = await renderPanel('BondMetrics', {
    rows: corrected, history: [], loaded: true, loadedOnce: true, runePriceUsd: 2,
    money: (value) => `$${Math.round(value)}`
  });
  assert.match(html, /\+\$\d+\/yr op fees/);

  const unavailable = buildBondRows(input);
  assert.ok(unavailable.every((row) => row.apr === null && row.apy === null && row.annualOperatorFeeRune === null));
  const summary = bondHistory.summarizeBondMetrics(unavailable);
  assert.equal(summary.pendingRewardRune, 1000);
  assert.equal(summary.bondRune, 100000);
  assert.equal(summary.apy, null);
  assert.equal(summary.annualRewardRune, null);
  assert.equal(summary.annualOperatorFeeRune, null);
});

test('reward loader pins observations, caches only the churn baseline and switches baselines after churn', async () => {
  const networkCalls = [];
  const vaultCalls = [];
  let churnHeight = 100;
  const load = createBondRewardLoader(async (height) => {
    networkCalls.push(height);
    return { bond_reward_rune: height === churnHeight ? '800' : '1000' };
  }, async (height) => {
    vaultCalls.push(height);
    return [{ status: 'ActiveVault', status_since: churnHeight }];
  });
  const state = { lastChurnHeight: 100, currentHeight: 200 };
  const first = await load(state);
  assert.equal(currentChurnRewardFraction(first, state), 0.2);
  await load({ ...state, currentHeight: 201 });
  assert.equal(networkCalls.filter((height) => height === 100).length, 1);
  assert.ok(networkCalls.includes(200) && networkCalls.includes(201));
  assert.deepEqual(vaultCalls, [200, 201]);
  churnHeight = 300;
  await load({ lastChurnHeight: 300, currentHeight: 400 });
  assert.ok(networkCalls.includes(400) && networkCalls.includes(300));
  assert.equal(await load({ lastChurnHeight: 100, currentHeight: 401 }), null, 'stale churn clock must not use new-cycle awards');
});

test('reward loader retries failed or invalid baseline reads without caching a false zero', async () => {
  for (const failure of ['throw', 'invalid']) {
    let baselineAttempts = 0;
    const load = createBondRewardLoader(async (height) => {
      if (height === 100 && ++baselineAttempts === 1) {
        if (failure === 'throw') throw new Error('rate limited');
        return {};
      }
      return { bond_reward_rune: height === 100 ? '800' : '1000' };
    }, async () => [{ status: 'ActiveVault', status_since: 100 }]);
    const state = { lastChurnHeight: 100, currentHeight: 200 };
    assert.equal(await load(state), null);
    assert.equal(currentChurnRewardFraction(await load(state), state), 0.2);
    assert.equal(baselineAttempts, 2);
  }
});


test('height verification requires exact exposed metadata and preserves the response for pending balances', async () => {
  for (const observed of [null, '201', '200', 'garbage']) {
    let verified;
    const response = new Response('{}', { headers: observed == null ? {} : { 'grpc-metadata-x-cosmos-block-height': observed } });
    const fetchPinned = heightCheckedFetch(200, (value) => { verified = value; }, async () => response);
    assert.equal(await fetchPinned('/thorchain/nodes'), response);
    assert.equal(verified, observed === '200');
  }
});

test('bond history chart model splits positive rewards, negative slashes, and live Pending earnings bars', () => {
  const entries = bondHistory.buildChurnHistory([
    { churn_height: 100, churn_timestamp: 1750000000, rune_stack: 1000e8, user_bond: 1000e8, rune_price: 2, operator_fee: 0, bond_slash: 0 },
    { churn_height: 200, churn_timestamp: 1750259200, rune_stack: 1248e8, user_bond: 1000e8, rune_price: 2, operator_fee: 0, bond_slash: 0 },
    // Same churn with +320 bond reward AND 11 RUNE direct bond slash (user_bond dropped 1248 -> 1237 without unbond).
    { churn_height: 300, churn_timestamp: 1750518400, rune_stack: 1557e8, user_bond: 1237e8, rune_price: 2, operator_fee: 0, bond_slash: 11e8 },
    { churn_height: 400, churn_timestamp: 1750777600, rune_stack: 2055e8, user_bond: 1557e8, rune_price: 2, operator_fee: 0, bond_slash: 0 }
  ]);

  // Direct bond slash is separated from bondChange (not miscounted as an unbond) and netted in summary earnings.
  assert.equal(entries[2].reward, 320e8);
  assert.equal(entries[2].bondSlash, 11e8);
  assert.equal(entries[2].bondChange, 0);
  assert.equal(bondHistory.churnEarnedRune(entries[2]), 309e8);
  const summary = bondHistory.summarizeBondMetrics([], entries);
  assert.equal(summary.netBondChangeRune, 0);
  assert.equal(summary.totalRewardsRune, 1055);
  assert.equal(summary.totalRewardsUsd, 2110);

  const model = buildBondHistoryChartModel(entries, {
    pendingBondRewardRune: 183,
    pendingOperatorFeeRune: 300,
    liveBondRune: 2055,
    runePriceUsd: 3
  });

  assert.equal(model.points.length, 5);
  assert.equal(model.hasPending, true);
  assert.equal(model.hasNegative, true);
  assert.equal(model.hasBars, true);

  // First churn is baseline (no bar).
  assert.equal(model.points[0].positiveRune, null);
  assert.equal(model.points[0].negativeRune, null);

  // Positive reward churn.
  assert.equal(model.points[1].positiveRune, 248);
  assert.equal(model.points[1].negativeRune, null);

  // Same churn with +320 bond reward and 11 RUNE direct slash draws both green (+320) and amber (-11) bars.
  assert.equal(model.points[2].positiveRune, 320);
  assert.equal(model.points[2].negativeRune, -11);
  assert.equal(model.points[2].bondSlashRune, 11);
  assert.equal(model.points[2].netEarnedRune, 309);

  // Pending bar sums accruing bond reward + operator fee, while projected stack excludes paid-out op fee.
  const pending = model.points[4];
  assert.equal(pending.label, 'Pending');
  assert.equal(pending.isPending, true);
  assert.equal(pending.positiveRune, 483);
  assert.equal(pending.runeStack, 2238);
  assert.equal(pending.currencyValue, 2238 * 3);

  // Cumulative net equals 248 + 309 + 498 + 483 = 1538.
  assert.equal(model.completedNetRune, 1055);
  assert.equal(model.pendingNetRune, 483);
  assert.equal(model.cumulativeNetRune, 1538);
  assert.ok(model.barAxisBounds.min < -11);
  assert.ok(model.barAxisBounds.max > 498);

  // Label formatter and collision-free label picker.
  assert.equal(formatChurnBarLabel(498), '498');
  assert.equal(formatChurnBarLabel(-11), '-11');
  assert.equal(formatChurnBarLabel(1434.4), '1,434');
  assert.equal(formatChurnBarLabel(12400), '12.4k');
  assert.equal(formatChurnBarLabel(0.05), '');

  const densePoints = Array.from({ length: 24 }, (_, idx) => ({
    positiveRune: idx === 5 ? 87 : idx === 16 ? 320 : idx === 22 ? 498 : idx === 23 ? 483 : 12,
    negativeRune: idx === 16 ? -11 : null,
    isPending: idx === 23
  }));
  const xCoords = densePoints.map((_, idx) => 50 + idx * 35);
  const picked = selectBarLabelIndices(densePoints, xCoords, { minGapPx: 30 });
  assert.ok(picked.positiveIndices.has(23), 'Pending bar is labeled');
  assert.ok(picked.positiveIndices.has(22), 'Tallest bar is labeled');
  assert.ok(picked.positiveIndices.has(16), 'Peak bar is labeled');
  assert.ok(picked.positiveIndices.has(5), 'Local peak bar is labeled');
  assert.ok(!picked.positiveIndices.has(1), 'Small non-peak bars stay unlabeled in dense view');
  assert.ok(picked.negativeIndices.has(16), 'Negative bar is labeled below zero');

  // Tight spacing enforces horizontal clearance between adjacent positive labels.
  const crowded = selectBarLabelIndices(densePoints, densePoints.map((_, idx) => 50 + idx * 10), { minGapPx: 30 });
  assert.ok(crowded.positiveIndices.has(23), 'Pending keeps priority when crowded');
  assert.ok(!crowded.positiveIndices.has(22), 'Adjacent bar within minGapPx is skipped to prevent overlap');

  // Drag-to-zoom range resolution and slice rescaling (including nested zoom).
  assert.deepEqual(resolveBondHistoryZoomRange(5, null, 1, 3), { start: 1, end: 3 });
  assert.deepEqual(resolveBondHistoryZoomRange(5, { start: 1, end: 3 }, 1, 2), { start: 2, end: 3 });
  assert.equal(resolveBondHistoryZoomRange(5, null, 0, 4), null, 'Full-span selection resets zoom');
  assert.deepEqual(resolveBondHistoryZoomRange(5, null, 2, 2), { start: 2, end: 3 }, 'Single-slot selection expands to 2 points');

  const sliced = sliceBondHistoryChartModel(model, { start: 1, end: 2 });
  assert.equal(sliced.isZoomed, true);
  assert.equal(sliced.points.length, 2);
  assert.equal(sliced.hasPending, false);
  assert.equal(sliced.hasNegative, true);
  assert.equal(sliced.completedNetRune, 557);
  assert.equal(sliced.pendingNetRune, 0);
  assert.equal(sliced.cumulativeNetRune, 557);
  assert.ok(sliced.barAxisBounds.max < model.barAxisBounds.max, 'Bar y-axis rescales tightly to zoomed slice');
  assert.ok(sliced.rangeLabel.includes('—'), 'Zoomed slice exposes human-readable range label');
  assert.equal(sliceBondHistoryChartModel(model, null).isZoomed, false);
});
