import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildChurnHistory,
  churnCsvRows,
  churnEarnedRune,
  combineChurnHistories,
  isBondEvent,
  mergeBondTxMaps
} from '../src/lib/position-tracker/bond-history.js';
import { calculateAPR, calculateAPY } from '../src/lib/utils/calculations.js';

const DAY = 86400;
const row = (height, day, stack, bond, price = 1) => ({
  churn_height: height,
  churn_timestamp: day * DAY,
  rune_stack: stack * 1e8,
  user_bond: bond == null ? null : bond * 1e8,
  rune_price: price
});

test('splits each churn into reward and the user\'s own bond change', () => {
  const history = buildChurnHistory([
    row(100, 1, 1000, 1000),
    row(200, 4, 1010, 1000),
    row(300, 7, 1520, 1500)
  ]);
  assert.deepEqual(history.map((entry) => entry.reward / 1e8), [0, 10, 20]);
  assert.deepEqual(history.map((entry) => entry.bondChange / 1e8), [0, 0, 490]);
  assert.equal(history[2].usdValue, 1520);
  assert.ok(history[1].apy > 0 && history[0].apy === 0);
  assert.ok(isBondEvent(history[2].bondChange) && !isBondEvent(history[1].bondChange));
});

test('a single address passes through unchanged', () => {
  const history = buildChurnHistory([row(100, 1, 1000, 1000), row(200, 4, 1010, 1000)]);
  assert.equal(combineChurnHistories([history, []]), history);
});

test('portfolio history sums stacks by churn height and keeps lagging addresses', () => {
  const a = buildChurnHistory([row(100, 1, 1000, 1000), row(200, 4, 1010, 1000), row(300, 7, 1020, 1010)]);
  // B starts a churn later (a bond event for the portfolio) and its history lags one churn.
  const b = buildChurnHistory([row(200, 4, 50, 50, 1), row(250, 5, 51, 50, 1)]);
  const combined = combineChurnHistories([a, b]);

  assert.deepEqual(combined.map((entry) => entry.height), [100, 200, 250, 300]);
  assert.deepEqual(combined.map((entry) => entry.runeStack / 1e8), [1000, 1060, 1061, 1071]);
  assert.deepEqual(combined.map((entry) => entry.bondChange / 1e8), [0, 50, 0, 0]);
  assert.deepEqual(combined.map((entry) => entry.reward / 1e8), [0, 10, 1, 10]);
  assert.equal(combined[3].usdValue, 1071);
});

test('merges bond transaction maps and exports newest churn first', () => {
  assert.deepEqual(mergeBondTxMaps([{ 200: ['A'] }, { 200: ['B'], 300: ['C'] }]), { 200: ['A', 'B'], 300: ['C'] });
  const rows = churnCsvRows(buildChurnHistory([row(100, 1, 1000, 1000), row(200, 4, 1010, 1000)]));
  assert.equal(rows[0].reward_rune, '10.0000');
  assert.equal(rows[1].date, '1970-01-02');
});

test('operator payouts stay separate from bonded rewards and stack but count toward churn earnings and APY', () => {
  const rows = [row(100, 1, 1000, 1000), row(200, 4, 1010, 1000)];
  const base = buildChurnHistory(rows);
  const operator = buildChurnHistory(rows.map((entry) => ({ ...entry, operator_fee: 5e8 })));
  assert.deepEqual(
    operator.map(({ operatorFee, apy, ...entry }) => entry),
    base.map(({ operatorFee, apy, ...entry }) => entry)
  );
  assert.deepEqual(operator.map((entry) => entry.operatorFee), [5e8, 5e8]);
  assert.deepEqual(operator.map((entry) => churnEarnedRune(entry)), [5e8, 15e8]);
  // Bond rewards compound in the stack while paid-out operator fees add their simple annualized rate.
  const expectedSingleApy = calculateAPY(calculateAPR(10e8, 1000e8, 3 * DAY)) + calculateAPR(5e8, 1000e8, 3 * DAY);
  assert.ok(Math.abs(operator[1].apy - expectedSingleApy) < 1e-10);
  assert.equal(operator[0].apy, 0);

  // Combining an operator wallet with a non-operator BP dilutes the operator-fee yield across the combined bond stack.
  const provider = buildChurnHistory([row(100, 1, 9000, 9000), row(200, 4, 9090, 9000)].map((entry) => ({ ...entry, operator_fee: 0 })));
  const combined = combineChurnHistories([operator, provider]);
  assert.deepEqual(combined.map((entry) => entry.operatorFee), [5e8, 5e8]);
  assert.equal(combined[1].reward, 100e8);
  assert.equal(churnEarnedRune(combined[1]), 105e8);
  const expectedCombinedApy = calculateAPY(calculateAPR(100e8, 10000e8, 3 * DAY)) + calculateAPR(5e8, 10000e8, 3 * DAY);
  assert.ok(Math.abs(combined[1].apy - expectedCombinedApy) < 1e-10);
  assert.ok(operator[1].apy > combined[1].apy && combined[1].apy > base[1].apy);

  // Large operator fees on a small own bond stay finite instead of overflowing compound APY.
  const smallBondNo = buildChurnHistory([
    { ...row(100, 1, 300, 300), operator_fee: 0 },
    { ...row(200, 4, 305, 300), operator_fee: 630e8 }
  ]);
  assert.ok(Number.isFinite(smallBondNo[1].apy));
  assert.ok(smallBondNo[1].apy > 200 && smallBondNo[1].apy < 300);
});

test('missing or lagging operator payouts stay unavailable instead of carrying forward or becoming zero', () => {
  const a = buildChurnHistory([{ ...row(100, 1, 1000, 1000), operator_fee: 5e8 }, { ...row(200, 4, 1010, 1000), operator_fee: 0 }]);
  const b = buildChurnHistory([{ ...row(100, 1, 100, 100), operator_fee: 2e8 }]);
  assert.deepEqual(combineChurnHistories([a, b]).map((entry) => entry.operatorFee), [7e8, null]);
  const unknown = buildChurnHistory([row(100, 1, 100, 100)]);
  assert.equal(combineChurnHistories([a, unknown])[0].operatorFee, null);
});

test('exports operator payouts only when relevant, with blank unknowns and explicit zero', () => {
  const history = buildChurnHistory([
    row(100, 1, 1000, 1000), { ...row(200, 4, 1010, 1000), operator_fee: 0 },
    { ...row(300, 7, 1020, 1010), operator_fee: 5e8 }
  ]);
  assert.deepEqual(churnCsvRows(history).map((entry) => entry.operator_fee_rune), ['5.0000', '0.0000', '']);
  assert.ok(!Object.hasOwn(churnCsvRows(history, false)[0], 'operator_fee_rune'));
  assert.equal(churnCsvRows(history.slice(0, 1), true)[0].operator_fee_rune, '');
});
