import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeTreasuryEntry, buildConsolidatedSection } from '../shared/treasury/model.js';
import { accountKey, filterPositions, treasuryView } from '../src/lib/treasury/positions.js';

const holding = (asset, usdValue) => ({ asset, chain: asset.split('.')[0], amount: 10, usdValue, hasMissingPrice: usdValue == null });
const original = finalizeTreasuryEntry({ address: 'first', chain: 'THOR', label: 'Module' }, {
  balances: [holding('THOR.TCY', 20)],
  lpPositions: [{ fullPool: 'ETH.USDC-01', pool: 'USDC', assetAmount: 7, runeAmount: 3, totalUsdValue: 10 }]
});
const active = finalizeTreasuryEntry({ address: 'second', chain: 'THOR', label: 'Second' }, {
  balances: [holding('THOR.TCY', 5), holding('ETH.USDC-01', null), holding('BASE.USDC-02', 5)],
  stakedPositions: [holding('THOR.TCY', 40)],
  bonds: [{ nodeAddress: 'node1', amount: 5, nodeStatus: 'Standby' }], runePrice: 2,
  lpPositions: [{ fullPool: 'ETH.USDC-01', pool: 'USDC', assetAmount: 8, runeAmount: 2, totalUsdValue: 10 }]
});
const sections = [{ key: 'original', entries: [original] }, { key: 'active', entries: [active] }];

test('treasury allocations use known values and retain unpriced assets, node status and both pool legs', () => {
  const view = treasuryView(sections, buildConsolidatedSection(sections), 2);
  assert.equal(view.total, 100);
  assert.deepEqual(view.allocations.map(a => a.percent), [20, 40, 10, 30]);
  assert.deepEqual(view.rows.map(r => r.value), [40, 25, 20, 10, 5, null]);
  const [pool] = filterPositions(view.rows, 'lpPositions', 'usdc');
  assert.equal(pool.item.assetAmount, 15);
  assert.equal(pool.item.runeAmount, 5);
  assert.deepEqual(pool.sources.map(s => s.entry.label), ['Module', 'Second']);
  assert.equal(filterPositions(view.rows, 'balances', 'USDC').length, 2);
  assert.equal(filterPositions(view.rows, 'unpriced', '')[0].chain, 'ETH');
  assert.equal(filterPositions(view.rows, '', 'standby')[0].value, 10);
});

test('treasury scopes recalculate allocation, ownership and warnings without changing the snapshot', () => {
  const all = buildConsolidatedSection(sections);
  const module = treasuryView(sections, all, 2, 'original');
  assert.equal(module.total, 30);
  assert.equal(module.unpriced, 0);
  assert.equal(module.rows[0].sources.length, 1);
  assert.equal(treasuryView(sections, all, 2, accountKey(active)).total, 70);
  assert.equal(treasuryView(sections, all, 2, 'gone').scope, '');
  assert.equal(all.summary.totalValue, 100);
  assert.ok(treasuryView([], null, 0).allocations.every(a => a.percent === 0));
});
