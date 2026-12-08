import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildChainFlows,
  foldSmallChains,
  swapAssetChain
} from '../shared/financials/chain-flows.js';
import {
  chainFlowMatrix,
  chainFlowSummary,
  layoutChainFlow
} from '../src/lib/financials/chain-flow.js';

const e8 = (rune) => String(BigInt(rune) * 100_000_000n);

test('assets map to the chain they live on, with wrapped forms counted as the underlying chain', () => {
  assert.equal(swapAssetChain('BTC.BTC'), 'BTC');
  assert.equal(swapAssetChain('ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48'), 'ETH');
  assert.equal(swapAssetChain('BTC~BTC'), 'BTC');
  assert.equal(swapAssetChain('ETH-USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48'), 'ETH');
  assert.equal(swapAssetChain('btc/btc'), 'BTC');
  assert.equal(swapAssetChain('THOR.RUNE'), 'THOR');
  assert.equal(swapAssetChain('THOR.TCY'), 'THOR');
  assert.equal(swapAssetChain('x/ruji'), 'THOR');
  assert.equal(swapAssetChain(''), '');
  assert.equal(swapAssetChain(null), '');
});

test('each direction of a chain pair is its own flow and chain totals match the flows', () => {
  const data = buildChainFlows([
    { inputAsset: 'BTC.BTC', outputAsset: 'ETH.ETH', runeE8: e8(60), swaps: 3 },
    { inputAsset: 'BTC~BTC', outputAsset: 'ETH.USDC-0XA0', runeE8: e8(40), swaps: 2 },
    { inputAsset: 'ETH.ETH', outputAsset: 'BTC.BTC', runeE8: e8(30), swaps: 1 },
    { inputAsset: 'ETH.ETH', outputAsset: 'ETH.USDC-0XA0', runeE8: e8(20), swaps: 4 },
    { inputAsset: 'THOR.RUNE', outputAsset: 'BTC-BTC', runeE8: e8(10), swaps: 1 },
    { inputAsset: 'BTC.BTC', outputAsset: '', runeE8: e8(5), swaps: 1 }
  ], { runePriceUsd: 2 });

  const flow = (from, to) => data.flows.find((item) => item.from === from && item.to === to);
  assert.equal(flow('BTC', 'ETH').rune, 100);
  assert.equal(flow('BTC', 'ETH').swaps, 5);
  assert.equal(flow('BTC', 'ETH').usd, 200);
  assert.equal(flow('ETH', 'BTC').rune, 30);
  assert.equal(flow('ETH', 'ETH').rune, 20);
  assert.equal(flow('THOR', 'BTC').rune, 10);

  assert.equal(data.totalRune, 160);
  assert.equal(data.totalUsd, 320);
  assert.equal(data.swaps, 11);
  assert.deepEqual(data.unattributed, { rune: 5, swaps: 1, usd: 10 });

  const chain = Object.fromEntries(data.chains.map((item) => [item.chain, item]));
  assert.equal(chain.BTC.outRune, 100);
  assert.equal(chain.BTC.inRune, 40);
  assert.equal(chain.ETH.outRune, 50);
  assert.equal(chain.ETH.inRune, 120);
  assert.equal(chain.THOR.outRune, 10);
  assert.equal(chain.THOR.inRune, 0);
  assert.equal(data.chains.reduce((sum, item) => sum + item.outRune, 0), data.totalRune);
  assert.equal(data.chains.reduce((sum, item) => sum + item.inRune, 0), data.totalRune);
  assert.deepEqual(data.chains.map((item) => item.chain), ['ETH', 'BTC', 'THOR']);
});

test('without a RUNE price the flows stay in RUNE and USD is null', () => {
  const data = buildChainFlows([{ inputAsset: 'BTC.BTC', outputAsset: 'ETH.ETH', runeE8: e8(1), swaps: 1 }]);
  assert.equal(data.runePriceUsd, null);
  assert.equal(data.totalUsd, null);
  assert.equal(data.flows[0].usd, null);
  assert.equal(buildChainFlows([]).totalRune, 0);
});

test('small chains fold into one OTHER chain without losing volume', () => {
  const data = buildChainFlows([
    { inputAsset: 'BTC.BTC', outputAsset: 'ETH.ETH', runeE8: e8(1000), swaps: 1 },
    { inputAsset: 'ETH.ETH', outputAsset: 'BTC.BTC', runeE8: e8(900), swaps: 1 },
    { inputAsset: 'DOGE.DOGE', outputAsset: 'BTC.BTC', runeE8: e8(3), swaps: 1 },
    { inputAsset: 'LTC.LTC', outputAsset: 'DOGE.DOGE', runeE8: e8(2), swaps: 1 }
  ], { runePriceUsd: 1 });
  const folded = foldSmallChains(data, { minShare: 0.01 });
  assert.deepEqual(folded.chains.map((item) => item.chain), ['BTC', 'ETH', 'OTHER']);
  assert.deepEqual(folded.folded.sort(), ['DOGE', 'LTC']);
  assert.equal(folded.flows.reduce((sum, item) => sum + item.rune, 0), data.totalRune);
  assert.equal(folded.flows.find((item) => item.from === 'OTHER' && item.to === 'OTHER').rune, 2);
  assert.equal(folded.chains.at(-1).outRune, 5);
  assert.equal(folded.chains.at(-1).inRune, 2);
  assert.deepEqual(foldSmallChains(data, { minShare: 0 }).folded, []);
});

test('layout sizes bars by volume and gives every direction a ribbon that fills its bars', () => {
  const data = buildChainFlows([
    { inputAsset: 'BTC.BTC', outputAsset: 'ETH.ETH', runeE8: e8(60), swaps: 1 },
    { inputAsset: 'ETH.ETH', outputAsset: 'BTC.BTC', runeE8: e8(30), swaps: 1 },
    { inputAsset: 'ETH.ETH', outputAsset: 'ETH.USDC-0XA0', runeE8: e8(10), swaps: 1 }
  ]);
  const layout = layoutChainFlow(data, { width: 600, height: 300, gap: 10, top: 0 });
  assert.equal(layout.ribbons.length, 3);
  const node = (side, chain) => layout[side].find((item) => item.chain === chain);
  const ribbon = (from, to) => layout.ribbons.find((item) => item.from === from && item.to === to);

  // 100 RUNE across 290 usable px (300 less one 10px gap).
  assert.ok(Math.abs(node('left', 'BTC').height - 174) < 1e-6);
  assert.ok(Math.abs(node('right', 'BTC').height - 87) < 1e-6);
  assert.ok(Math.abs(ribbon('BTC', 'ETH').thickness - 174) < 1e-6);
  for (const side of ['left', 'right']) {
    for (const item of layout[side]) {
      const key = side === 'left' ? 'from' : 'to';
      const used = layout.ribbons.filter((r) => r[key] === item.chain).reduce((sum, r) => sum + r.thickness, 0);
      assert.ok(Math.abs(used - item.height) < 1e-6, `${side} ${item.chain} is filled by its ribbons`);
    }
  }
  assert.ok(node('left', 'BTC').x < node('right', 'BTC').x);
  assert.match(ribbon('BTC', 'ETH').path, /^M[\d.]+ [\d.]+ C/);
  assert.deepEqual(layoutChainFlow(buildChainFlows([])).ribbons, []);
});

test('chain summary nets received against sent and the matrix keeps both directions', () => {
  const data = buildChainFlows([
    { inputAsset: 'BTC.BTC', outputAsset: 'ETH.ETH', runeE8: e8(60), swaps: 1 },
    { inputAsset: 'ETH.ETH', outputAsset: 'BTC.BTC', runeE8: e8(30), swaps: 1 }
  ], { runePriceUsd: 2 });
  assert.deepEqual(chainFlowSummary(data, 'BTC'), { chain: 'BTC', unit: 'usd', sent: 120, received: 60, net: -60 });
  assert.equal(chainFlowSummary(data, 'SOL'), null);
  assert.equal(chainFlowSummary(buildChainFlows([
    { inputAsset: 'BTC.BTC', outputAsset: 'ETH.ETH', runeE8: e8(60), swaps: 1 }
  ]), 'ETH').unit, 'rune');

  const matrix = chainFlowMatrix(data);
  assert.deepEqual(matrix.chains, ['BTC', 'ETH']);
  assert.equal(matrix.rows[0].cells[1].rune, 60);
  assert.equal(matrix.rows[1].cells[0].rune, 30);
  assert.equal(matrix.rows[0].cells[0], null);
});
