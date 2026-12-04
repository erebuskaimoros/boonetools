import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { fromBaseUnit, normalizeAsset } from '../src/lib/utils/blockchain.js';

const chartSource = readFileSync(new URL('../src/lib/limit-orders/chart-data.js', import.meta.url), 'utf8')
  .replace(/^import[\s\S]*?;\n/gm, '')
  .replace(/^export /gm, '');
const apiSource = readFileSync(new URL('../src/lib/limit-orders/api.js', import.meta.url), 'utf8')
  .replace(/^import[\s\S]*?;\n/gm, '')
  .replace(/^export /gm, '');

const actionDateToMs = (value) => Math.floor(Number(value || 0) / 1e6);
const normalizeMarketTradeAction = (action, ctx) => {
  const dateMs = actionDateToMs(action?.date);
  return {
    txId: action?.in?.[0]?.txID || '',
    dateMs,
    sourcePriceUsd: ctx.getSourcePriceUsdAt?.(dateMs) ?? ctx.fallbackSourcePriceUsd,
    targetPriceUsd: ctx.getTargetPriceUsdAt?.(dateMs) ?? ctx.fallbackTargetPriceUsd
  };
};

function createHarness({ midgard, thornode }) {
  const chartCtx = runInNewContext(`${chartSource}\n({ CHART_RANGE_OPTIONS, ThorchainChartDataProvider, thorchainChartDataProvider })`, {
    normalizeAsset,
    midgard
  });
  const apiCtx = runInNewContext(`${apiSource}\n({ DEFAULT_HISTORY_MAX_PAGES, DEFAULT_WALLET_ORDER_MAX_PAGES, fetchPairMarketHistory, fetchWalletPairOrders, fetchWalletTradeHistory })`, {
    fromBaseUnit,
    normalizeAsset,
    actionDateToMs,
    normalizeMarketTradeAction,
    thorchainChartDataProvider: chartCtx.thorchainChartDataProvider,
    midgard,
    thornode,
    console
  });
  return { ...chartCtx, ...apiCtx };
}

test('limit-orders history caps pages at 2, uses client cache, and reuses cached chart USD candles', async () => {
  const actionCalls = [];
  const historyCalls = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const swapAction = (idx) => ({
    status: 'success',
    date: String(BigInt(nowSec - idx * 60) * 1_000_000_000n),
    in: [{ txID: `TX-${idx}`, coins: [{ asset: 'BTC.BTC', amount: '10000000' }] }],
    out: [{ coins: [{ asset: 'ETH.ETH', amount: '200000000' }] }],
    metadata: { swap: { memo: '=:ETH.ETH:0x1', txType: 'swap' } }
  });

  const harness = createHarness({
    midgard: {
      getActions: async (params, opts) => {
        actionCalls.push({ params, opts });
        return { actions: Array.from({ length: 50 }, (_, i) => swapAction(actionCalls.length * 100 + i)) };
      },
      getPoolHistory: async (asset, params, opts) => {
        historyCalls.push({ kind: 'pool', asset, params, opts });
        return {
          intervals: [
            { startTime: String(nowSec - 21600), endTime: String(nowSec - 10800), openPriceUSD: '60000', highPriceUSD: '61000', lowPriceUSD: '59000', closePriceUSD: '60500' },
            { startTime: String(nowSec - 10800), endTime: String(nowSec), openPriceUSD: '60500', highPriceUSD: '61500', lowPriceUSD: '60000', closePriceUSD: '61000' }
          ]
        };
      },
      getRuneHistory: async (params, opts) => {
        historyCalls.push({ kind: 'rune', params, opts });
        return { intervals: [] };
      },
      getSwapHistory: async () => ({ intervals: [] })
    },
    thornode: { getLimitSwaps: async () => ({ limit_swaps: [], pagination: { has_next: false } }) }
  });

  assert.equal(harness.DEFAULT_HISTORY_MAX_PAGES, 2);
  assert.equal(harness.DEFAULT_WALLET_ORDER_MAX_PAGES, 5);

  // Warm chart candles first (normal load does not force cache: false).
  await harness.thorchainChartDataProvider.getAssetHistory('BTC.BTC', '7D');
  await harness.thorchainChartDataProvider.getAssetHistory('ETH.ETH', '7D');
  assert.equal(historyCalls.length, 2);
  assert.equal(historyCalls[0].opts.cache, undefined);

  // fetchPairMarketHistory reuses cached chart candles (0 extra getPoolHistory calls) and caps at 2 pages.
  const rows = await harness.fetchPairMarketHistory('BTC.BTC', 'ETH.ETH', { limit: 100 });
  assert.equal(actionCalls.length, 2);
  assert.equal(actionCalls[0].opts.cache, undefined);
  assert.equal(historyCalls.length, 2, 'cached chart candles avoid redundant /history/depths calls');
  assert.ok(rows.length > 0);
});

test('fetchWalletPairOrders caps pagination at 5 pages by default', async () => {
  let pages = 0;
  const harness = createHarness({
    midgard: { getActions: async () => ({ actions: [] }) },
    thornode: {
      getLimitSwaps: async () => {
        pages += 1;
        return {
          limit_swaps: [{
            swap: {
              tx: { id: `ORDER-${pages}`, coins: [{ asset: 'BTC.BTC', amount: '100' }] },
              target_asset: 'ETH.ETH',
              trade_target: '200'
            }
          }],
          pagination: { has_next: true }
        };
      }
    }
  });

  const orders = await harness.fetchWalletPairOrders(['thor1test'], 'BTC.BTC', 'ETH.ETH');
  assert.equal(pages, 5);
  assert.equal(orders.length, 5);
});
