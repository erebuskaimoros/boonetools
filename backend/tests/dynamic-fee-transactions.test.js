import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:1/test';

const {
  MAX_BLOCKS_PER_REQUEST,
  MAX_PAGES,
  buildDynamicFeeEpochTransactions,
  fetchDynamicFeeActions,
  getDynamicFeeEventHeights,
  getDynamicFeeEpochTransactions
} = await import('../src/shared/dynamic-fee-transactions.js');
const { TtlSingleFlightCache } = await import('../src/lib/ttl-cache.js');
const {
  LIVE_CACHE_TTL_MS,
  LIVE_HEIGHT_SNAP_BLOCKS,
  handleDynamicFeeTransactions
} = await import('../src/handlers/dynamic-fee-transactions.js');

function swapAction({
  txId = 'TX-1',
  height = 100,
  lastHeight = 101,
  memo = '=:ETH.USDT:destination:0/0/2:ss:60'
} = {}) {
  return {
    date: '1784733021737170017',
    height: String(height),
    in: [{
      txID: txId,
      coins: [{ amount: '2000000', asset: 'BTC.BTC' }]
    }],
    out: [{
      coins: [{ amount: '300000000', asset: 'ETH.USDT-0xabc' }]
    }],
    pools: ['BTC.BTC', 'ETH.USDT-0xabc'],
    status: 'success',
    metadata: {
      swap: {
        inPriceUSD: '60000',
        isStreamingSwap: lastHeight > height,
        liquidityFee: '120000',
        memo,
        streamingSwapMeta: { lastHeight: String(lastHeight) }
      }
    }
  };
}

function swapEvent(attributes) {
  return {
    type: 'swap',
    attributes: Object.entries(attributes).map(([key, value]) => ({
      key,
      value: String(value)
    }))
  };
}

test('getDynamicFeeEventHeights intersects streaming execution with the selected epoch', () => {
  const action = swapAction({ height: 95, lastHeight: 105 });
  assert.deepEqual(
    getDynamicFeeEventHeights(
      [action],
      'THOR.RUNE|BTC.BTC',
      { startHeight: 100, endHeight: 102 }
    ),
    [100, 101, 102]
  );
});

test('buildDynamicFeeEpochTransactions uses only selected-pair events in the selected epoch', async () => {
  const action = swapAction();
  const memo = action.metadata.swap.memo;
  const fetchedHeights = [];

  const result = await buildDynamicFeeEpochTransactions({
    actions: [action],
    pair: 'THOR.RUNE|BTC.BTC',
    range: { startHeight: 100, endHeight: 101 },
    fetchBlockResults: async (height) => {
      fetchedHeights.push(height);
      return {
        result: {
          finalize_block_events: [
            swapEvent({
              id: 'TX-1',
              pool: 'BTC.BTC',
              coin: '10000 BTC.BTC',
              emit_asset: '99970000 THOR.RUNE',
              liquidity_fee_in_rune: '30000',
              memo
            }),
            swapEvent({
              id: 'TX-1',
              pool: 'ETH.USDT-0xabc',
              coin: '99970000 THOR.RUNE',
              emit_asset: '500000 ETH.USDT-0xabc',
              liquidity_fee_in_rune: '30000',
              memo
            }),
            swapEvent({
              id: 'TX-1',
              pool: 'BTC.BTC',
              coin: '100 BTC.BTC',
              emit_asset: '900000 THOR.RUNE',
              liquidity_fee_in_rune: '9000',
              memo: 'affiliate:conversion'
            })
          ]
        }
      };
    }
  });

  assert.deepEqual(fetchedHeights, [100, 101]);
  assert.equal(result.scanned_block_count, 2);
  assert.equal(result.matched_swap_event_count, 2);
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].feeScope, 'selected_pair_epoch');
  assert.equal(result.transactions[0].pairSwapEventCount, 2);
  assert.equal(Math.abs(result.transactions[0].realizedFeeBps - 3) < 1e-12, true);
});

test('fetchDynamicFeeActions follows opaque Midgard page tokens', async () => {
  const calls = [];
  const actions = await fetchDynamicFeeActions({
    affiliate: 'ss',
    asset: 'BTC.BTC',
    fromHeight: 100,
    toHeight: 200,
    fetchActions: async (params) => {
      calls.push(params);
      return params.prevPageToken
        ? { actions: [swapAction({ txId: 'TX-2', height: 102 })], meta: {} }
        : {
            actions: [swapAction({ txId: 'TX-1', height: 101 })],
            meta: { prevPageToken: 'opaque-token' }
          };
    }
  });

  assert.deepEqual(actions.map((action) => action.in[0].txID), ['TX-1', 'TX-2']);
  assert.equal(calls[1].prevPageToken, 'opaque-token');
  assert.equal(calls[1].fromHeight, undefined);
});

test('dynamic fee transaction scans cap pages and blocks gracefully with truncated=true', async () => {
  assert.equal(MAX_PAGES, 15);
  assert.equal(MAX_BLOCKS_PER_REQUEST, 150);

  let pageCalls = 0;
  let blockCalls = 0;
  const result = await getDynamicFeeEpochTransactions({
    affiliate: 'ss',
    asset: 'BTC.BTC',
    pair: 'THOR.RUNE|BTC.BTC',
    range: { startHeight: 14401, endHeight: 28800, live: false },
    epochBlocks: 14400,
    maxPages: 2,
    maxBlocks: 3,
    fetchActions: async () => {
      pageCalls += 1;
      return {
        actions: [swapAction({ txId: `TX-${pageCalls}`, height: 14401, lastHeight: 14410 })],
        meta: { prevPageToken: `page-${pageCalls}` }
      };
    },
    fetchBlockResults: async () => {
      blockCalls += 1;
      return { result: { finalize_block_events: [] } };
    }
  });

  assert.equal(pageCalls, 2);
  assert.equal(blockCalls, 3);
  assert.equal(result.truncated, true);
  assert.equal(result.scanned_block_count, 3);
});

test('handleDynamicFeeTransactions enforces allowlist, epoch alignment, and 50-block live snapping', async () => {
  assert.equal(LIVE_CACHE_TTL_MS, 180_000);
  assert.equal(LIVE_HEIGHT_SNAP_BLOCKS, 50);

  const allowlist = {
    affiliates: new Set(['ss']),
    pairsByAffiliate: new Map([['ss', new Set(['THOR.RUNE|BTC.BTC'])]]),
    epochBlocks: 14400,
    blockHeight: 28873
  };
  const calls = [];
  const stored = new Map();
  const cache = new TtlSingleFlightCache({ ttlMs: LIVE_CACHE_TTL_MS });
  const baseOpts = {
    loadAllowlist: async () => allowlist,
    requestCache: cache,
    getCachedResponse: async (key) => stored.get(key) || null,
    setCachedResponse: async (key, payload, ttlMs) => stored.set(key, { payload, ttlMs }),
    getTransactions: async (params) => {
      calls.push(params);
      return { transactions: [], scanned_block_count: 0, matched_swap_event_count: 0, truncated: true };
    }
  };

  // Unknown affiliate or pair -> 404 with 0 upstream work.
  const badPair = await handleDynamicFeeTransactions(
    {},
    new URL('http://127.0.0.1/dynamic-fee-transactions?affiliate=ss&asset=ETH.ETH&pair=THOR.RUNE|ETH.ETH&start_height=14401&end_height=28800&epoch_blocks=14400&live=false'),
    baseOpts
  );
  assert.equal(badPair.status, 404);
  assert.equal(calls.length, 0);

  // Misaligned start_height -> 400.
  const misaligned = await handleDynamicFeeTransactions(
    {},
    new URL('http://127.0.0.1/dynamic-fee-transactions?affiliate=ss&asset=BTC.BTC&pair=THOR.RUNE|BTC.BTC&start_height=14402&end_height=28800&epoch_blocks=14400&live=false'),
    baseOpts
  );
  assert.equal(misaligned.status, 400);
  assert.equal(calls.length, 0);

  // Live requests with distinct client end_heights snap to 28850 and share one cache entry.
  const live1 = await handleDynamicFeeTransactions(
    {},
    new URL('http://127.0.0.1/dynamic-fee-transactions?affiliate=ss&asset=BTC.BTC&pair=THOR.RUNE|BTC.BTC&start_height=28801&end_height=28871&epoch_blocks=14400&live=true'),
    baseOpts
  );
  const live2 = await handleDynamicFeeTransactions(
    {},
    new URL('http://127.0.0.1/dynamic-fee-transactions?affiliate=ss&asset=BTC.BTC&pair=THOR.RUNE|BTC.BTC&start_height=28801&end_height=28873&epoch_blocks=14400&live=true'),
    baseOpts
  );
  assert.equal(live1.status, 200);
  assert.equal(live2.status, 200);
  assert.equal(live1.body.end_height, 28850);
  assert.equal(live1.body.truncated, true);
  assert.equal(calls.length, 1);
  assert.equal(live2.headers['X-Boone-Cache'], 'memory');
});
