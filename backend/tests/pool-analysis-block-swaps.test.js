import test from 'node:test';
import assert from 'node:assert/strict';

import {
  POOL_ANALYSIS_SWAP_WRITE_STATUS,
  POOL_ANALYSIS_WS_SOURCE,
  RPC_MAX_BATCH_SIZE,
  attachBlockRunePrice,
  computeVolumeUsdE2,
  createListenerPoolSwapWriter,
  decodeSwapEventText,
  extractStableSwapImpliedRunePriceE8,
  fetchPoolAnalysisSwapBlockBatch,
  formatE8Decimal,
  parseIsoTimestampNs,
  parsePoolAnalysisSwapBlock
} from '../src/shared/pool-analysis-block-swaps.js';
import { ingestPoolAnalysisHistory } from '../src/shared/pool-analysis-ingestion.js';
import { buildPoolAnalysisReadModel } from '../src/shared/pool-analysis.js';

function b64(value) {
  return Buffer.from(String(value), 'utf8').toString('base64');
}

function swapEvent(attrs, { encoded = false } = {}) {
  return {
    type: 'swap',
    attributes: Object.entries(attrs).map(([key, value]) => ({
      key: encoded ? b64(key) : key,
      value: encoded ? b64(value) : String(value)
    }))
  };
}

test('parseIsoTimestampNs parses exact RFC3339 nanoseconds and rejects invalid timestamps', () => {
  // Live-verified boundary heights from swap-parity spec:
  // h=28953280 (19:09:54.018963065Z) < 19:10:00Z <= h=28953281 (19:10:00.800909713Z)
  const before = parseIsoTimestampNs('2026-12-04T19:09:54.018963065Z');
  const boundary = parseIsoTimestampNs('2026-12-04T19:10:00Z');
  const after = parseIsoTimestampNs('2026-12-04T19:10:00.800909713Z');
  assert.equal(before, 1796411394018963065n);
  assert.equal(boundary, 1796411400000000000n);
  assert.equal(after, 1796411400800909713n);
  assert.ok(before < boundary);
  assert.ok(after >= boundary);

  // Offset timezone and fractional padding
  assert.equal(
    parseIsoTimestampNs('2026-12-04T14:10:00.5-05:00'),
    1796411400500000000n
  );
  // Date object input
  assert.equal(
    parseIsoTimestampNs(new Date('2026-12-04T19:10:00.123Z')),
    1796411400123000000n
  );
  // Invalid calendar dates and malformed strings
  assert.equal(parseIsoTimestampNs('2026-02-31T00:00:00Z'), null);
  assert.equal(parseIsoTimestampNs('not-a-date'), null);
  assert.equal(parseIsoTimestampNs(''), null);
});

test('decodeSwapEventText preserves short plaintext strings while decoding canonical base64', () => {
  for (const plaintext of ['LTC', 'ZEC', 'dx', 'ej', 'swap', 'BTC.BTC', 'THOR.RUNE', '0', 'true']) {
    assert.equal(decodeSwapEventText(plaintext), plaintext, `must not corrupt ${plaintext}`);
  }
  assert.equal(decodeSwapEventText(b64('pool')), 'pool');
  assert.equal(decodeSwapEventText(b64('LTC')), 'LTC');
  assert.equal(decodeSwapEventText(b64('ZEC')), 'ZEC');
  assert.equal(decodeSwapEventText(b64('dx')), 'dx');
  assert.equal(decodeSwapEventText(b64('ej')), 'ej');
  assert.equal(decodeSwapEventText(b64('0')), '0');
});

test('parsePoolAnalysisSwapBlock produces identical totals for WS NewBlock, RPC finalize_block_events, legacy end_block_events, and base64 events', () => {
  const events = [
    // toAsset (L1): volume = from_e8 = 1000000000
    swapEvent({
      pool: 'BTC.BTC',
      coin: '1000000000 THOR.RUNE',
      emit_asset: '500000 BTC.BTC',
      liquidity_fee_in_rune: '2500000',
      memo: '=:BTC.BTC:bc1qtest:0:dx:10'
    }),
    // toRune (trade asset): volume = to_e8 + fee = 990000000 + 10000000 = 1000000000
    swapEvent({
      pool: 'BTC.BTC',
      coin: '500000 BTC~BTC',
      emit_asset: '990000000 THOR.RUNE',
      liquidity_fee_in_rune: '10000000',
      memo: '=:THOR.RUNE:thor1test:0:ej:10'
    }),
    // Double swap leg 1 (secured ZEC -> RUNE) + leg 2 (RUNE -> synth ETH)
    swapEvent({
      pool: 'ZEC.ZEC',
      coin: '200000000 ZEC-ZEC',
      emit_asset: '400000000 THOR.RUNE',
      liquidity_fee_in_rune: '5000000',
      memo: '=:ETH/ETH:thor1dest:0:LTC:5'
    }),
    swapEvent({
      pool: 'ETH.ETH',
      coin: '400000000 THOR.RUNE',
      emit_asset: '15000000 ETH/ETH',
      liquidity_fee_in_rune: '4000000',
      memo: '=:ETH/ETH:thor1dest:0:ZEC:5'
    }),
    // Native THOR.TCY & THOR.RUJI & X/ contract pools MUST be kept
    swapEvent({
      pool: 'THOR.TCY',
      coin: '300000000 THOR.RUNE',
      emit_asset: '1200000000 THOR.TCY',
      liquidity_fee_in_rune: '1500000',
      memo: 'TWFu' // 4-char plaintext that would round-trip as base64 if not guarded by event-level plaintext key detection!
    }),
    swapEvent({
      pool: 'THOR.RUJI',
      coin: '500000000 THOR.RUJI',
      emit_asset: '100000000 THOR.RUNE',
      liquidity_fee_in_rune: '1000000'
    }),
    swapEvent({
      pool: 'X/RUJIRA-CUSTOM',
      coin: '200000000 THOR.RUNE',
      emit_asset: '200000000 X/RUJIRA-CUSTOM',
      liquidity_fee_in_rune: '500000'
    }),
    // Exclusions: stable_reserve, derived THOR.BTC / THOR.TOR, neither-side-RUNE
    swapEvent({
      pool: 'THOR.TOR',
      coin: '100000000 ETH.USDC-0XA0B8',
      emit_asset: '100000000 ETH.USDT-0XDAC1',
      liquidity_fee_in_rune: '100000',
      stable_reserve: 'true'
    }),
    swapEvent({
      pool: 'THOR.BTC',
      coin: '100000000 THOR.RUNE',
      emit_asset: '100000 THOR.BTC',
      liquidity_fee_in_rune: '100000'
    }),
    swapEvent({
      pool: 'THOR.TOR',
      coin: '100000000 THOR.RUNE',
      emit_asset: '47313522 THOR.TOR',
      liquidity_fee_in_rune: '100000'
    }),
    swapEvent({
      pool: 'BTC.BTC',
      coin: '100000 BTC.BTC',
      emit_asset: '100000 ETH.ETH',
      liquidity_fee_in_rune: '100000'
    }),
    // Nested schedule_start..schedule_end MUST be ignored
    { type: 'schedule_start', attributes: [] },
    swapEvent({
      pool: 'BTC.BTC',
      coin: '999999999999 THOR.RUNE',
      emit_asset: '999999 BTC.BTC',
      liquidity_fee_in_rune: '999999999'
    }),
    { type: 'schedule_end', attributes: [] }
  ];

  const encodedEvents = events.map((event) => (
    event.type === 'swap'
      ? {
          type: 'swap',
          attributes: event.attributes.map(({ key, value }) => ({ key: b64(key), value: b64(value) }))
        }
      : event
  ));

  const txNoise = [{
    events: [swapEvent({
      pool: 'BTC.BTC',
      coin: '888888888888 THOR.RUNE',
      emit_asset: '888888 BTC.BTC',
      liquidity_fee_in_rune: '888888888'
    })]
  }];

  const wsBlock = parsePoolAnalysisSwapBlock({
    block: { header: { height: '28953478', time: '2026-12-04T19:15:00.123456789Z' } },
    result_finalize_block: { events, tx_results: txNoise }
  }, 28953478);

  const rpcBlock = parsePoolAnalysisSwapBlock({
    result: {
      height: '28953478',
      finalize_block_events: events,
      txs_results: txNoise
    }
  }, 28953478);

  const legacyEndBlock = parsePoolAnalysisSwapBlock({
    result: {
      height: '28953478',
      end_block_events: encodedEvents,
      txs_results: txNoise
    }
  }, 28953478);

  assert.equal(wsBlock.complete, true);
  assert.equal(wsBlock.swapEventCount, 7);
  assert.equal(wsBlock.blockTimeNs, 1796411700123456789n);
  assert.deepEqual(wsBlock.pools, rpcBlock.pools);
  assert.deepEqual(wsBlock.pools, legacyEndBlock.pools);
  assert.deepEqual(wsBlock.pools, [
    { asset: 'BTC.BTC', volumeRuneE8: '2000000000', feesRuneE8: '12500000', swapCount: 2 },
    { asset: 'ETH.ETH', volumeRuneE8: '400000000', feesRuneE8: '4000000', swapCount: 1 },
    { asset: 'THOR.RUJI', volumeRuneE8: '101000000', feesRuneE8: '1000000', swapCount: 1 },
    { asset: 'THOR.TCY', volumeRuneE8: '300000000', feesRuneE8: '1500000', swapCount: 1 },
    { asset: 'X/RUJIRA-CUSTOM', volumeRuneE8: '200000000', feesRuneE8: '500000', swapCount: 1 },
    { asset: 'ZEC.ZEC', volumeRuneE8: '405000000', feesRuneE8: '5000000', swapCount: 1 }
  ]);
});

test('parsePoolAnalysisSwapBlock handles zero-swap blocks, fails closed on malformed swaps, and rejects height/lane errors', () => {
  const empty = parsePoolAnalysisSwapBlock({
    result: { height: '100', finalize_block_events: [{ type: 'rewards', attributes: [] }] }
  }, 100);
  assert.equal(empty.complete, true);
  assert.equal(empty.swapEventCount, 0);
  assert.deepEqual(empty.pools, []);

  const malformed = parsePoolAnalysisSwapBlock({
    result: {
      height: '101',
      finalize_block_events: [
        swapEvent({
          pool: 'BTC.BTC',
          coin: '100000000 THOR.RUNE',
          emit_asset: '10000 BTC.BTC',
          liquidity_fee_in_rune: '100000'
        }),
        swapEvent({
          pool: 'ETH.ETH',
          coin: 'broken-coin',
          emit_asset: '10000 ETH.ETH',
          liquidity_fee_in_rune: '100000'
        })
      ]
    }
  }, 101);
  assert.equal(malformed.complete, false);
  assert.equal(malformed.malformedEventCount, 1);
  assert.equal(malformed.swapEventCount, 1);

  assert.throws(() => parsePoolAnalysisSwapBlock({ result: { height: '102', finalize_block_events: [] } }, 103), /height/);
  assert.throws(() => parsePoolAnalysisSwapBlock({ result: { height: '102' } }, 102), /unavailable/);
  assert.throws(() => parsePoolAnalysisSwapBlock({ error: { message: 'height 102 is not available' } }, 102), /not available/);
});

test('computeVolumeUsdE2 uses exact BigInt half-away-from-zero rounding and formatE8Decimal preserves exact precision', () => {
  // 1 RUNE at $0.50 -> 50 cents
  assert.equal(computeVolumeUsdE2('100000000', '50000000'), '50');
  // Exact half-cent (0.1 RUNE * $0.05 = $0.005 = 0.5 cents) -> rounds up to 1 cent
  assert.equal(computeVolumeUsdE2('10000000', '5000000'), '1');
  // Just below half-cent -> rounds down to 0 cents
  assert.equal(computeVolumeUsdE2('49999999999999', '1'), '0');
  assert.equal(computeVolumeUsdE2('50000000000000', '1'), '1');
  // Beyond Number.MAX_SAFE_INTEGER without float drift
  assert.equal(computeVolumeUsdE2('9007199254740993000000', '100000000'), '9007199254740993');
  // Null or invalid price -> null
  assert.equal(computeVolumeUsdE2('100000000', null), null);
  assert.equal(computeVolumeUsdE2('100000000', '0'), null);

  assert.equal(formatE8Decimal('47313522'), '0.47313522');
  assert.equal(formatE8Decimal('200000000'), '2');
  assert.equal(formatE8Decimal('0'), null);
});

test('extractStableSwapImpliedRunePriceE8 derives median RUNE/USD price from stablecoin swaps and attaches to pools', () => {
  const payload = {
    result: {
      height: '28953480',
      finalize_block_events: [
        // toAsset: 100 RUNE in, 0.1 RUNE fee -> 99.9 net RUNE -> 49.95 USDC => $0.50000000
        swapEvent({
          pool: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48',
          coin: '10000000000 THOR.RUNE',
          emit_asset: '4995000000 ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48',
          liquidity_fee_in_rune: '10000000'
        }),
        // toRune: 48 USDT in -> 99.9 RUNE out + 0.1 RUNE fee = 100 gross RUNE => $0.48000000
        swapEvent({
          pool: 'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7',
          coin: '4800000000 ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7',
          emit_asset: '9990000000 THOR.RUNE',
          liquidity_fee_in_rune: '10000000'
        }),
        // Third stable swap: $0.49000000 -> median is $0.49000000
        swapEvent({
          pool: 'AVAX.USDC-0XB97EF9EF8734C71904D8002F8B6BC66DD9C48A6E',
          coin: '4900000000 AVAX.USDC-0XB97EF9EF8734C71904D8002F8B6BC66DD9C48A6E',
          emit_asset: '9990000000 THOR.RUNE',
          liquidity_fee_in_rune: '10000000'
        }),
        // Non-stable pool ignored for implied price
        swapEvent({
          pool: 'BTC.BTC',
          coin: '10000000000 THOR.RUNE',
          emit_asset: '50000 BTC.BTC',
          liquidity_fee_in_rune: '10000000'
        })
      ]
    }
  };
  const implied = extractStableSwapImpliedRunePriceE8(payload);
  assert.equal(implied, '49000000');

  const parsed = parsePoolAnalysisSwapBlock(payload, 28953480);
  assert.equal(parsed.impliedRunePriceUsdE8, '49000000');
  const priced = attachBlockRunePrice(parsed, {
    runePriceUsdE8: parsed.impliedRunePriceUsdE8,
    runePriceSource: 'thorchain-rpc:stable-swap-implied'
  });
  assert.equal(priced.runePriceUsdE8, '49000000');
  const btc = priced.pools.find((p) => p.asset === 'BTC.BTC');
  assert.equal(btc.volumeUsdE2, '4900'); // 100 RUNE * $0.49 = $49.00 = 4900 cents
});

test('createListenerPoolSwapWriter caches thornode-core network.rune_price_in_tor for 60s, ignores oracle_prices, rejects stale prices, and isolates errors', async () => {
  let clock = Date.parse('2026-12-04T19:05:00Z');
  let coreCalls = 0;
  let corePayload = {
    payload: {
      network: { rune_price_in_tor: '47313522' },
      oracle_prices: { prices: [{ symbol: 'RUNE', price: '9.99' }] },
      field_meta: { network: { status: 'fresh', fetched_at: '2026-12-04T19:04:30Z' } }
    }
  };
  const saved = [];
  const logs = [];
  const fakeClient = { query: async () => ({ rows: [] }) };
  const writer = createListenerPoolSwapWriter({
    client: fakeClient,
    getThorNodeCoreSnapshot: async () => {
      coreCalls += 1;
      return corePayload;
    },
    priceMaxAgeMs: 300_000,
    cacheTtlMs: 60_000,
    now: () => clock,
    log: (msg) => logs.push(msg),
    save: async (_client, blocks) => {
      saved.push(...blocks);
      return blocks.length;
    }
  });

  const block1 = parsePoolAnalysisSwapBlock({
    block: { header: { height: '28953100', time: '2026-12-04T19:05:00.123456789Z' } },
    result_finalize_block: {
      events: [swapEvent({
        pool: 'BTC.BTC',
        coin: '1000000000 THOR.RUNE',
        emit_asset: '5000 BTC.BTC',
        liquidity_fee_in_rune: '1000000'
      })]
    }
  }, 28953100);

  const res1 = await writer.writeBlock(block1, { blockTime: '2026-12-04T19:05:00.123Z' });
  assert.equal(res1.persisted, true);
  assert.equal(res1.priced, true);
  assert.equal(coreCalls, 1);
  // Preserved exact nanosecond timestamp from WS header rather than millisecond-truncated option
  assert.equal(saved[0].blockTimeNs, 1796411100123456789n);
  // Used network.rune_price_in_tor (0.47313522), NOT oracle_prices (9.99)
  assert.equal(saved[0].runePriceUsdE8, '47313522');
  assert.equal(saved[0].runePriceSource, 'thornode-core:network');
  assert.equal(saved[0].pools[0].volumeUsdE2, '473');

  // Within 60s cache window -> 0 additional core snapshot reads
  clock += 30_000;
  await writer.writeBlock({ ...block1, height: 28953101, blockTime: '2026-12-04T19:05:30.000000001Z', blockTimeNs: 1796411130000000001n });
  assert.equal(coreCalls, 1);

  // After 60s with ONLY oracle_prices (no network.rune_price_in_tor) -> price MUST be null
  clock += 60_000;
  corePayload = {
    payload: {
      network: {},
      oracle_prices: { prices: [{ symbol: 'RUNE', price: '0.50' }] },
      field_meta: { network: { status: 'fresh', fetched_at: '2026-12-04T19:06:20Z' } }
    }
  };
  const res3 = await writer.writeBlock({ ...block1, height: 28953102, blockTime: '2026-12-04T19:06:30.000000000Z', blockTimeNs: 1796411190000000000n });
  assert.equal(coreCalls, 2);
  assert.equal(res3.priced, false);
  assert.equal(saved[2].runePriceUsdE8, null);
  assert.equal(saved[2].pools[0].volumeUsdE2, null);

  // Stale network price (> 5m old) -> price MUST be null
  clock += 61_000;
  corePayload = {
    payload: {
      network: { rune_price_in_tor: '47313522' },
      field_meta: { network: { status: 'cached', fetched_at: '2026-12-04T19:00:00Z' } }
    }
  };
  const res4 = await writer.writeBlock({ ...block1, height: 28953103, blockTime: '2026-12-04T19:07:31.000000000Z', blockTimeNs: 1796411251000000000n });
  assert.equal(res4.priced, false);
  assert.equal(saved[3].runePriceUsdE8, null);

  // Save failure is isolated (does not throw) and surfaces in getStats()
  const failingWriter = createListenerPoolSwapWriter({
    client: fakeClient,
    getThorNodeCoreSnapshot: async () => corePayload,
    log: (msg) => logs.push(msg),
    save: async () => { throw new Error('db write timeout'); }
  });
  const resFail = await failingWriter.writeBlock(block1);
  assert.equal(resFail.persisted, false);
  assert.equal(resFail.status, POOL_ANALYSIS_SWAP_WRITE_STATUS.FAILED);
  assert.equal(resFail.complete, false);
  assert.match(resFail.error, /db write timeout/);
  assert.match(failingWriter.getStats().last_pool_swap_error, /db write timeout/);
  assert.equal(writer.getStats().pool_swap_blocks_persisted, 4);
  assert.equal(writer.getStats().pool_swap_events_seen, 4);
});

test('createListenerPoolSwapWriter returns explicit B1 persistence status distinguishing complete_empty, complete_nonempty, incomplete, and failed', async () => {
  const saved = [];
  const fakeClient = { query: async () => ({ rows: [] }) };
  const corePayload = {
    payload: {
      network: { rune_price_in_tor: '50000000' },
      field_meta: { network: { status: 'fresh', fetched_at: '2026-12-04T19:05:00Z' } }
    }
  };
  const writer = createListenerPoolSwapWriter({
    client: fakeClient,
    getThorNodeCoreSnapshot: async () => corePayload,
    now: () => Date.parse('2026-12-04T19:05:00Z'),
    save: async (_client, blocks) => {
      saved.push(...blocks);
      return blocks.length;
    }
  });

  // 1. complete_empty (valid zero-swap block)
  const emptyBlock = parsePoolAnalysisSwapBlock({
    block: { header: { height: '28953200', time: '2026-12-04T19:05:00.000000000Z' } },
    result_finalize_block: { events: [{ type: 'rewards', attributes: [] }] }
  }, 28953200);
  const emptyRes = await writer.writeBlock(emptyBlock);
  assert.equal(emptyRes.persisted, true);
  assert.equal(emptyRes.status, 'complete_empty');
  assert.equal(emptyRes.complete, true);
  assert.equal(emptyRes.swapEventCount, 0);

  // 2. complete_nonempty (valid block with swaps)
  const swapBlock = parsePoolAnalysisSwapBlock({
    block: { header: { height: '28953201', time: '2026-12-04T19:05:06.000000000Z' } },
    result_finalize_block: {
      events: [swapEvent({
        pool: 'BTC.BTC',
        coin: '100000000 THOR.RUNE',
        emit_asset: '10000 BTC.BTC',
        liquidity_fee_in_rune: '1000000'
      })]
    }
  }, 28953201);
  const nonemptyRes = await writer.writeBlock(swapBlock);
  assert.equal(nonemptyRes.persisted, true);
  assert.equal(nonemptyRes.status, 'complete_nonempty');
  assert.equal(nonemptyRes.complete, true);
  assert.equal(nonemptyRes.swapEventCount, 1);

  // 3. incomplete (block containing a malformed swap event)
  const incompleteBlock = parsePoolAnalysisSwapBlock({
    block: { header: { height: '28953202', time: '2026-12-04T19:05:12.000000000Z' } },
    result_finalize_block: {
      events: [swapEvent({
        pool: 'ETH.ETH',
        coin: 'bad-coin-payload',
        emit_asset: '10000 ETH.ETH',
        liquidity_fee_in_rune: '1000000'
      })]
    }
  }, 28953202);
  const incompleteRes = await writer.writeBlock(incompleteBlock);
  assert.equal(incompleteRes.persisted, true);
  assert.equal(incompleteRes.status, 'incomplete');
  assert.equal(incompleteRes.complete, false);
  assert.equal(incompleteRes.swapEventCount, 0);

  // 4. failed (missing block / missing client / DB failure) - NEVER confused with complete_empty!
  const missingRes = await writer.writeBlock(null);
  assert.equal(missingRes.persisted, false);
  assert.equal(missingRes.status, 'failed');
  assert.equal(missingRes.complete, false);
  assert.equal(missingRes.swapEventCount, 0);

  const failingWriter = createListenerPoolSwapWriter({
    client: fakeClient,
    getThorNodeCoreSnapshot: async () => corePayload,
    now: () => Date.parse('2026-12-04T19:05:00Z'),
    save: async () => { throw new Error('connection lost'); }
  });
  const failRes = await failingWriter.writeBlock(emptyBlock);
  assert.equal(failRes.persisted, false);
  assert.equal(failRes.status, 'failed');
  assert.equal(failRes.complete, false);
  assert.equal(failRes.swapEventCount, 0);
  assert.notEqual(failRes.status, emptyRes.status);
});

test('fetchPoolAnalysisSwapBlockBatch enforces max batch 10, unwraps NativeSwap single-item responses, and keeps aborts cooldown-safe', async () => {
  await assert.rejects(
    () => fetchPoolAnalysisSwapBlockBatch({}, []),
    /Invalid Pool Analysis swap RPC batch size/
  );
  await assert.rejects(
    () => fetchPoolAnalysisSwapBlockBatch({}, Array.from({ length: RPC_MAX_BATCH_SIZE + 1 }, (_, i) => i + 1)),
    /Invalid Pool Analysis swap RPC batch size/
  );

  // NativeSwap single-item unwrap
  const unwrapped = await fetchPoolAnalysisSwapBlockBatch({}, [28953478], {
    bases: ['https://rpc.example.invalid'],
    transport: async (opts) => {
      assert.equal(opts.path, '/');
      assert.equal(opts.request.method, 'POST');
      const body = JSON.parse(opts.request.body);
      assert.equal(body.length, 1);
      assert.equal(body[0].method, 'block_results');
      assert.equal(body[0].params.height, '28953478');
      return { jsonrpc: '2.0', id: '28953478', result: { height: '28953478', finalize_block_events: [] } };
    }
  });
  assert.ok(Array.isArray(unwrapped));
  assert.equal(unwrapped.length, 1);
  assert.equal(unwrapped[0].id, '28953478');

  // Abort-safe cooldown: aborted signal must not trigger cooldown DB writes
  const controller = new AbortController();
  let cooldownWrites = 0;
  const fakeClient = {
    query: async (sql) => {
      if (sql.includes('provider_circuit_breakers')) cooldownWrites += 1;
      return { rows: [] };
    }
  };
  await assert.rejects(() => fetchPoolAnalysisSwapBlockBatch(fakeClient, [28953478], {
    signal: controller.signal,
    bases: ['https://rpc.example.invalid'],
    transport: async (opts) => {
      const abortErr = new DOMException('aborted', 'AbortError');
      controller.abort(abortErr);
      await opts.onProviderError?.(abortErr, { url: 'https://rpc.example.invalid/' });
      throw abortErr;
    }
  }), /aborted/);
  assert.equal(cooldownWrites, 0, 'intentional abort must not write a provider cooldown');
});

test('ingestion WS-first steady-state uses lazy /health gate (0 Midgard calls when no pending closed days) and auto-falls back to Midgard on WS failure', async () => {
  const cutoff = Date.parse('2026-12-04T19:15:00Z') / 1000;
  const now = '2026-12-04T19:17:00Z';
  const assets = ['BTC.BTC', 'ETH.ETH'];
  const coreSnapshot = {
    payload: {
      field_meta: { pools: { status: 'fresh', fetched_at: now } },
      pools: assets.map((asset) => ({
        asset, status: 'available', balance_rune: '100000000', balance_asset: '100000000', asset_tor_price: '200000000'
      }))
    }
  };

  // Case 1: WS succeeds and no closed days pending -> ZERO Midgard requests!
  const midgardCalls1 = [];
  const rollingSources1 = [];
  const result1 = await ingestPoolAnalysisHistory({}, {
    rolling: true,
    wsRollups: true,
    assets,
    now,
    coreSnapshot,
    pruneSwapBlocks: async () => ({ prunedBlocks: 0 }),
    resolveWsRollup: async () => ({
      ok: true,
      cutoff,
      source: POOL_ANALYSIS_WS_SOURCE,
      heads: new Map(assets.map((asset) => [asset, {
        asset, day: '2026-12-04', interval_start: '2026-12-04T00:00:00.000Z',
        interval_end: '2026-12-04T19:15:00.000Z', volume_rune_e8: '500000000',
        volume_usd_e2: '250', fees_rune_e8: '5000000', rune_price_usd: '0.5',
        partial: true, source: POOL_ANALYSIS_WS_SOURCE
      }])),
      stats: { repairedBlocks: 2, missingBlocks: 2 }
    }),
    loadLocalWindow: async () => ({ ok: false, reason: 'missing-boundaries' }),
    loadPendingDays: async () => [],
    loadCompletedDays: async () => [],
    loadBoundarySnapshots: async () => [],
    saveIntradaySnapshot: async () => {},
    saveRollingSnapshot: async (_client, _asset, _periods, _at, opts) => rollingSources1.push(opts?.source),
    upsert: async (_client, rows) => rows.length,
    upsertDepths: async (_client, rows) => rows.length,
    updateSyncState: async () => {},
    fetchMidgard: async (route) => {
      midgardCalls1.push(route);
      throw new Error(`Unexpected Midgard request: ${route}`);
    }
  });
  assert.deepEqual(midgardCalls1, [], 'WS steady-state with no pending closed days must make 0 Midgard calls');
  assert.equal(result1.live_source, POOL_ANALYSIS_WS_SOURCE);
  assert.equal(result1.live_fallback_reason, '');
  assert.equal(result1.ws_repaired_blocks, 2);
  assert.equal(result1.failed_pools, 0);
  assert.deepEqual(rollingSources1, [`${POOL_ANALYSIS_WS_SOURCE}+completed-days`, `${POOL_ANALYSIS_WS_SOURCE}+completed-days`]);

  // Case 2: WS fails closed (gap > repair cap) -> automatic Midgard fallback using midnight-aligned prefix only
  const midgardCalls2 = [];
  const result2 = await ingestPoolAnalysisHistory({}, {
    rolling: true,
    wsRollups: true,
    assets: ['BTC.BTC'],
    now,
    healthNow: now,
    coreSnapshot,
    pruneSwapBlocks: async () => ({ prunedBlocks: 0 }),
    resolveWsRollup: async () => ({
      ok: false,
      fallbackReason: 'gap-exceeds-repair-cap',
      stats: { repairedBlocks: 0, missingBlocks: 1200 }
    }),
    loadLocalWindow: async () => ({ ok: false }),
    loadPendingDays: async () => [],
    loadRollingEdges: async () => null,
    loadCompletedDays: async () => [],
    loadBoundarySnapshots: async () => [],
    saveIntradaySnapshot: async () => {},
    saveRollingSnapshot: async () => {},
    upsert: async (_client, rows) => rows.length,
    upsertDepths: async (_client, rows) => rows.length,
    updateSyncState: async () => {},
    fetchMidgard: async (route) => {
      midgardCalls2.push(route);
      if (route === '/health') return { database: true, inSync: true, lastAggregated: { height: 1, timestamp: cutoff + 20 } };
      const url = new URL(route, 'https://fixture.invalid');
      // Must NEVER issue a non-midnight same-day no-interval query!
      assert.equal(Number(url.searchParams.get('from')) % 86400, 0);
      assert.equal(Number(url.searchParams.get('to')), cutoff);
      return {
        meta: {
          startTime: url.searchParams.get('from'),
          endTime: url.searchParams.get('to'),
          totalVolume: '100000000', totalVolumeUSD: '50', totalFees: '1000000', runePriceUSD: '0.5'
        }
      };
    }
  });
  assert.equal(result2.live_source, 'liquify-midgard-swaps');
  assert.equal(result2.live_fallback_reason, 'gap-exceeds-repair-cap');
  assert.equal(result2.ws_missing_blocks, 1200);
  assert.equal(result2.failed_pools, 0);
  assert.equal(midgardCalls2.length, 2);
});

test('buildPoolAnalysisReadModel dynamically reports WS vs Midgard history provenance', async () => {
  const baseCore = {
    payload: {
      pools: [{ asset: 'BTC.BTC', status: 'Available', balance_rune: '100000000', balance_asset: '100000000' }],
      oracle_prices: { prices: [{ symbol: 'RUNE', price: '0.5' }] },
      field_meta: { pools: { status: 'fresh' }, oracle_prices: { status: 'fresh' } }
    }
  };
  const wsModel = await buildPoolAnalysisReadModel({}, {
    now: '2026-12-04T19:17:00Z',
    getCoreSnapshot: async () => baseCore,
    loadAggregates: async () => [{
      asset: 'BTC.BTC', period_id: '24h', period_days: 1, observed_days: 1,
      window_mode: 'rolling', snapshot_ready: true, snapshot_cutoff: '2026-12-04T19:15:00Z',
      snapshot_source: 'thorchain-block-swaps+completed-days',
      volume_rune_e8: '100000000', volume_usd: 50, fees_rune_e8: '1000000', fees_usd: 0.5
    }],
    loadSyncStates: async () => []
  });
  assert.equal(wsModel.payload.sources.history, 'thorchain-block-swaps:quarter-hour-prefixes+liquify-midgard:completed-days');

  const midgardModel = await buildPoolAnalysisReadModel({}, {
    now: '2026-12-04T19:17:00Z',
    getCoreSnapshot: async () => baseCore,
    loadAggregates: async () => [{
      asset: 'BTC.BTC', period_id: '24h', period_days: 1, observed_days: 1,
      window_mode: 'rolling', snapshot_ready: true, snapshot_cutoff: '2026-12-04T19:15:00Z',
      snapshot_source: 'liquify-midgard:exact-swaps+completed-days',
      volume_rune_e8: '100000000', volume_usd: 50, fees_rune_e8: '1000000', fees_usd: 0.5
    }],
    loadSyncStates: async () => []
  });
  assert.equal(midgardModel.payload.sources.history, 'liquify-midgard:quarter-hour-prefixes+completed-days');
});
