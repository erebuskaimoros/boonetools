import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';

const {
  buildCompactRapidSwapPreviewRow,
  createRapidSwapWsProcessor,
  decodeRapidSwapEventText,
  parseRapidSwapBlockEvents,
  repairRapidSwapBlockGap
} = await import('../src/shared/rapid-swaps-ws.js');

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

const SAMPLE_PRICE_INDEX = {
  runePriceUsd: 0.5,
  prices: new Map([
    ['THOR.RUNE', 0.5],
    ['ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7', 1],
    ['ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', 1],
    ['BTC.BTC', 80_000],
    ['ZEC~ZEC', 100],
    ['ZEC.ZEC', 100],
    ['AVAX~AVAX', 10],
    ['AVAX.AVAX', 10],
    ['LTC~LTC', 80],
    ['LTC.LTC', 80]
  ])
};

test('decodeRapidSwapEventText and parseRapidSwapBlockEvents never corrupt plaintext dx, ej, LTC, ZEC, or RUNE', () => {
  for (const token of ['dx', 'ej', 'LTC', 'ZEC', 'RUNE', 'THOR', 'BTC', 'ETH']) {
    assert.equal(decodeRapidSwapEventText(token), token);
  }
  assert.equal(decodeRapidSwapEventText(b64('dx')), 'dx');
  assert.equal(decodeRapidSwapEventText(b64('pool')), 'pool');
  assert.equal(decodeRapidSwapEventText(b64('tx_id')), 'tx_id');

  const plaintextBlock = {
    block: { header: { height: '28953600', time: '2026-12-04T19:00:00Z' } },
    result_finalize_block: {
      events: [
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: 'TX_PLAIN_1' },
            { key: 'pool', value: 'ZEC.ZEC' },
            { key: 'chain', value: 'ZEC' },
            { key: 'from', value: 'thor1user' },
            { key: 'coin', value: '100000000 ZEC~ZEC' },
            { key: 'emit_asset', value: '20000000000 THOR.RUNE' },
            { key: 'liquidity_fee_in_rune', value: '10000000' },
            { key: 'swap_slip', value: '10' },
            { key: 'streaming_swap_quantity', value: '4' },
            { key: 'streaming_swap_count', value: '1' },
            { key: 'memo', value: '=:LTC~LTC:thor1user:0/0/4:dx:50' },
            { key: 'stable_reserve', value: 'false' }
          ]
        },
        {
          type: 'affiliate_fee',
          attributes: [
            { key: 'tx_id', value: 'TX_PLAIN_1' },
            { key: 'thorname', value: 'dx' },
            { key: 'memo', value: '=:LTC~LTC:thor1user:0/0/4:dx:50' },
            { key: 'asset', value: 'LTC~LTC' },
            { key: 'fee_bps', value: '50' },
            { key: 'fee_amount', value: '500' },
            { key: 'gross_amount', value: '100000' }
          ]
        },
        {
          type: 'affiliate_fee',
          attributes: [
            { key: 'tx_id', value: 'TX_PLAIN_2' },
            { key: 'thorname', value: 'ej' },
            { key: 'asset', value: 'LTC.LTC' }
          ]
        },
        // Nested schedule block must be ignored
        { type: 'schedule_start', attributes: [] },
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: 'TX_SCHEDULED_IGNORED' },
            { key: 'pool', value: 'LTC.LTC' },
            { key: 'liquidity_fee_in_rune', value: '999' }
          ]
        },
        { type: 'schedule_end', attributes: [] },
        // Legacy base64 event must still decode cleanly (including 3-byte unpadded base64 values like "100")
        {
          type: 'streaming_swap',
          attributes: [
            { key: b64('tx_id'), value: b64('TX_B64_1') },
            { key: b64('interval'), value: b64('0') },
            { key: b64('quantity'), value: b64('4') },
            { key: b64('count'), value: b64('4') },
            { key: b64('last_height'), value: b64('100') },
            { key: b64('deposit'), value: b64('1000 LTC~LTC') },
            { key: b64('in'), value: b64('1000 LTC~LTC') },
            { key: b64('out'), value: b64('500 ZEC~ZEC') }
          ]
        }
      ]
    }
  };

  const parsed = parseRapidSwapBlockEvents(plaintextBlock);
  assert.equal(parsed.swaps.length, 1);
  assert.equal(parsed.swaps[0].chain, 'ZEC');
  assert.equal(parsed.affiliateFees.get('TX_PLAIN_1')[0].thorname, 'dx');
  assert.equal(parsed.affiliateFees.get('TX_PLAIN_2')[0].thorname, 'ej');
  assert.equal(parsed.rapidCandidates.length, 1);
  assert.equal(parsed.rapidCandidates[0].tx_id, 'TX_B64_1');
  assert.equal(parsed.rapidCandidates[0].last_height, 100);
  assert.equal(parsed.rapidCandidates[0].in, '1000 LTC~LTC');
  assert.equal(parsed.rapidCandidates[0].out, '500 ZEC~ZEC');
});

test('createRapidSwapWsProcessor resolves clean multi-block rapid swaps with 0 /thorchain/tx calls, exact fees, affiliate, and net outbound', async () => {
  const txId = 'AAA111';
  const memo = '=:b:bc1dest/0xrefund:4900473/0/4:v0:50';
  const upserted = [];
  const candidates = [];
  let txLookups = 0;

  const processor = createRapidSwapWsProcessor({
    client: { query: async () => ({ rows: [] }) },
    getPriceIndex: async () => SAMPLE_PRICE_INDEX,
    resolveTx: async () => { txLookups += 1; return null; },
    upsertSwap: async (_client, row) => { upserted.push(row); },
    upsertCandidate: async (_client, hint) => { candidates.push(hint); }
  });

  // Block 100: sub-swaps 1 & 2
  await processor.processBlock({
    block: { header: { height: '100', time: '2026-12-04T19:00:00.000Z' } },
    result_finalize_block: {
      events: [
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: txId },
            { key: 'pool', value: 'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7' },
            { key: 'from', value: '0xsrc' },
            { key: 'coin', value: '50000000000 ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7' },
            { key: 'emit_asset', value: '100000000000 THOR.RUNE' },
            { key: 'liquidity_fee_in_rune', value: '1000' },
            { key: 'swap_slip', value: '12' },
            { key: 'streaming_swap_quantity', value: '4' },
            { key: 'streaming_swap_count', value: '1' },
            { key: 'memo', value: memo },
            { key: 'stable_reserve', value: 'false' }
          ]
        },
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: txId },
            { key: 'pool', value: 'BTC.BTC' },
            { key: 'from', value: '0xsrc' },
            { key: 'coin', value: '100000000000 THOR.RUNE' },
            { key: 'emit_asset', value: '625000 BTC.BTC' },
            { key: 'liquidity_fee_in_rune', value: '2000' },
            { key: 'swap_slip', value: '10' },
            { key: 'streaming_swap_quantity', value: '4' },
            { key: 'streaming_swap_count', value: '1' },
            { key: 'memo', value: memo },
            { key: 'stable_reserve', value: 'false' }
          ]
        }
      ]
    }
  });

  // Block 101: final sub-swaps + scheduled_outbound + streaming_swap + post-streaming affiliate conversion swap
  const result = await processor.processBlock({
    block: { header: { height: '101', time: '2026-12-04T19:00:06.000Z' } },
    result_finalize_block: {
      events: [
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: txId },
            { key: 'pool', value: 'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7' },
            { key: 'from', value: '0xsrc' },
            { key: 'coin', value: '50000000000 ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7' },
            { key: 'emit_asset', value: '100000000000 THOR.RUNE' },
            { key: 'liquidity_fee_in_rune', value: '1500' },
            { key: 'swap_slip', value: '12' },
            { key: 'streaming_swap_quantity', value: '4' },
            { key: 'streaming_swap_count', value: '4' },
            { key: 'memo', value: memo },
            { key: 'stable_reserve', value: 'false' }
          ]
        },
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: txId },
            { key: 'pool', value: 'BTC.BTC' },
            { key: 'from', value: '0xsrc' },
            { key: 'coin', value: '100000000000 THOR.RUNE' },
            { key: 'emit_asset', value: '625000 BTC.BTC' },
            { key: 'liquidity_fee_in_rune', value: '2500' },
            { key: 'swap_slip', value: '10' },
            { key: 'streaming_swap_quantity', value: '4' },
            { key: 'streaming_swap_count', value: '4' },
            { key: 'memo', value: memo },
            { key: 'stable_reserve', value: 'false' }
          ]
        },
        {
          type: 'affiliate_fee',
          attributes: [
            { key: 'tx_id', value: txId },
            { key: 'thorname', value: 'v0' },
            { key: 'memo', value: memo },
            { key: 'asset', value: 'BTC.BTC' },
            { key: 'fee_bps', value: '50' },
            { key: 'fee_amount', value: '12500' },
            { key: 'gross_amount', value: '2500000' }
          ]
        },
        {
          type: 'scheduled_outbound',
          attributes: [
            { key: 'in_hash', value: txId },
            { key: 'to_address', value: 'bc1dest' },
            { key: 'coin_asset', value: 'BTC.BTC' },
            { key: 'coin_amount', value: '2484761' }
          ]
        },
        {
          type: 'streaming_swap',
          attributes: [
            { key: 'tx_id', value: txId },
            { key: 'interval', value: '0' },
            { key: 'quantity', value: '4' },
            { key: 'count', value: '4' },
            { key: 'last_height', value: '101' },
            { key: 'deposit', value: '200000000000 ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7' },
            { key: 'in', value: '200000000000 ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7' },
            { key: 'out', value: '2500000 BTC.BTC' },
            { key: 'failed_swaps', value: '' }
          ]
        },
        // Affiliate conversion swap emitted AFTER streaming_swap must be included in liquidityFee
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: txId },
            { key: 'pool', value: 'BTC.BTC' },
            { key: 'from', value: '0xsrc' },
            { key: 'coin', value: '12500 BTC.BTC' },
            { key: 'emit_asset', value: '2000000000 THOR.RUNE' },
            { key: 'liquidity_fee_in_rune', value: '500' },
            { key: 'swap_slip', value: '10' },
            { key: 'streaming_swap_quantity', value: '1' },
            { key: 'streaming_swap_count', value: '1' },
            { key: 'memo', value: '=:THOR.RUNE:thor1aff:0:v0:0' },
            { key: 'stable_reserve', value: 'false' }
          ]
        }
      ]
    }
  });

  assert.equal(txLookups, 0);
  assert.equal(candidates.length, 0);
  assert.equal(result.ingested, 1);
  assert.equal(upserted.length, 1);
  const row = upserted[0];
  assert.equal(row.tx_id, txId);
  assert.equal(row.action_height, 100);
  assert.equal(row.action_date, '2026-12-04T19:00:00.000Z');
  assert.equal(row.blocks_used, 2);
  assert.equal(row.streaming_count, 4);
  assert.equal(row.affiliate, 'v0');
  assert.equal(row.destination_address, 'bc1dest');
  assert.equal(row.output_amount_base, '2484761');
  assert.equal(row.liquidity_fee_base, '7500');
  assert.equal(row.swap_slip_bps, 22);
  assert.equal(row.raw_action.source, 'ws');
  assert.equal(processor.getStats().ws_mode, 'finalize_block_events');
  assert.equal(processor.getStats().thornode_tx_lookups, 0);
  assert.equal(processor.getStats().latest_swap_action.height, 101);
});

test('createRapidSwapWsProcessor admits partial rapid swaps, rejects 100%-refunded swaps, and calls /thorchain/tx at most once when failed_swaps is non-empty', async () => {
  const upserted = [];
  const candidates = [];
  const lookedUp = [];

  const processor = createRapidSwapWsProcessor({
    client: { query: async () => ({ rows: [] }) },
    getPriceIndex: async () => SAMPLE_PRICE_INDEX,
    resolveTx: async (txId) => {
      lookedUp.push(txId);
      return {
        consensus_height: 200,
        finalised_height: 201,
        observed_tx: {
          tx: {
            id: txId,
            from_address: 'thor1arb',
            memo: '=:AVAX~AVAX:thor1arb:100/0/10:sto:0',
            coins: [{ asset: 'ZEC~ZEC', amount: '15000000' }]
          }
        }
      };
    },
    upsertSwap: async (_client, row) => { upserted.push(row); },
    upsertCandidate: async (_client, hint) => { candidates.push(hint); }
  });

  const outcome = await processor.processBlock({
    block: { header: { height: '201', time: '2026-12-04T19:05:00.000Z' } },
    result_finalize_block: {
      events: [
        // 100%-refunded streaming swap (in=0, out=0): MUST be rejected with 0 tx lookups
        {
          type: 'streaming_swap',
          attributes: [
            { key: 'tx_id', value: 'TX_REFUNDED_100' },
            { key: 'interval', value: '0' },
            { key: 'quantity', value: '3' },
            { key: 'count', value: '3' },
            { key: 'last_height', value: '201' },
            { key: 'deposit', value: '15000000 ZEC~ZEC' },
            { key: 'in', value: '0 ZEC~ZEC' },
            { key: 'out', value: '0 AVAX~AVAX' },
            { key: 'failed_swaps', value: '0, 1, 2' }
          ]
        },
        // Partial rapid swap (count=5 < quantity=10, blocks_used=2 -> 5 > 2) with failed_swaps="0"
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: 'TX_PARTIAL_RAPID' },
            { key: 'pool', value: 'ZEC.ZEC' },
            { key: 'from', value: 'thor1arb' },
            { key: 'coin', value: '5000000 ZEC~ZEC' },
            { key: 'emit_asset', value: '1000000000 THOR.RUNE' },
            { key: 'liquidity_fee_in_rune', value: '5000' },
            { key: 'swap_slip', value: '15' },
            { key: 'streaming_swap_quantity', value: '10' },
            { key: 'streaming_swap_count', value: '5' },
            { key: 'memo', value: '=:AVAX~AVAX:thor1arb:100/0/10:sto:0' },
            { key: 'stable_reserve', value: 'false' }
          ]
        },
        {
          type: 'streaming_swap',
          attributes: [
            { key: 'tx_id', value: 'TX_PARTIAL_RAPID' },
            { key: 'interval', value: '0' },
            { key: 'quantity', value: '10' },
            { key: 'count', value: '5' },
            { key: 'last_height', value: '201' },
            { key: 'deposit', value: '15000000 ZEC~ZEC' },
            { key: 'in', value: '10000000 ZEC~ZEC' },
            { key: 'out', value: '99000000 AVAX~AVAX' },
            { key: 'failed_swaps', value: '0' }
          ]
        }
      ]
    }
  });

  assert.equal(outcome.skippedRefunded, 1);
  assert.equal(outcome.ingested, 1);
  assert.deepEqual(lookedUp, ['TX_PARTIAL_RAPID']);
  assert.equal(candidates.length, 0);
  assert.equal(upserted.length, 1);
  assert.equal(upserted[0].tx_id, 'TX_PARTIAL_RAPID');
  assert.equal(upserted[0].action_height, 200);
  assert.equal(upserted[0].blocks_used, 2);
  assert.equal(upserted[0].streaming_quantity, 10);
  assert.equal(upserted[0].streaming_count, 5);
  assert.equal(upserted[0].affiliate, 'sto');
  assert.equal(upserted[0].liquidity_fee_base, '5000');
});

test('repairRapidSwapBlockGap replays missed heights via RPC block_results, respects maxBlocks, and advances watermark when caught up', async () => {
  const rpcCalls = [];
  const upserted = [];
  const watermarks = [];
  let prunedCalls = 0;

  const client = {
    query: async (sql) => {
      if (sql.includes('chain_block_headers')) {
        return {
          rows: [
            { height: 301, block_time: '2026-12-04T19:10:00Z' },
            { height: 302, block_time: '2026-12-04T19:10:06Z' }
          ]
        };
      }
      return { rows: [] };
    }
  };

  const repaired = await repairRapidSwapBlockGap(client, {
    fromHeight: 301,
    toHeight: 302,
    maxBlocks: 10,
    getPriceIndex: async () => SAMPLE_PRICE_INDEX,
    resolveTx: async () => null,
    upsertSwap: async (_c, row) => { upserted.push(row); },
    advanceWatermark: async (_c, info) => { watermarks.push(info); },
    pruneCandidates: async () => { prunedCalls += 1; return 2; },
    rpcRequest: async (path, params) => {
      rpcCalls.push({ path, height: params.height });
      if (params.height === 301) {
        return {
          result: {
            height: '301',
            finalize_block_events: [
              {
                type: 'swap',
                attributes: [
                  { key: 'id', value: 'TX_GAP_1' },
                  { key: 'pool', value: 'ZEC.ZEC' },
                  { key: 'from', value: 'thor1gap' },
                  { key: 'coin', value: '100000000 ZEC~ZEC' },
                  { key: 'emit_asset', value: '20000000000 THOR.RUNE' },
                  { key: 'liquidity_fee_in_rune', value: '4000' },
                  { key: 'swap_slip', value: '10' },
                  { key: 'streaming_swap_quantity', value: '3' },
                  { key: 'streaming_swap_count', value: '1' },
                  { key: 'memo', value: '=:THOR.RUNE:thor1gap:0/0/3:dx:0' },
                  { key: 'stable_reserve', value: 'false' }
                ]
              },
              {
                type: 'streaming_swap',
                attributes: [
                  { key: 'tx_id', value: 'TX_GAP_1' },
                  { key: 'interval', value: '0' },
                  { key: 'quantity', value: '3' },
                  { key: 'count', value: '3' },
                  { key: 'last_height', value: '301' },
                  { key: 'deposit', value: '300000000 ZEC~ZEC' },
                  { key: 'in', value: '300000000 ZEC~ZEC' },
                  { key: 'out', value: '60000000000 THOR.RUNE' },
                  { key: 'failed_swaps', value: '' }
                ]
              }
            ]
          }
        };
      }
      return { result: { height: String(params.height), finalize_block_events: [] } };
    }
  });

  assert.equal(repaired.repairedBlocks, 2);
  assert.equal(repaired.ingested, 1);
  assert.equal(repaired.truncated, false);
  assert.deepEqual(rpcCalls, [
    { path: '/block_results', height: 301 },
    { path: '/block_results', height: 302 }
  ]);
  assert.equal(upserted.length, 1);
  assert.equal(upserted[0].tx_id, 'TX_GAP_1');
  assert.equal(upserted[0].affiliate, 'dx');
  assert.equal(watermarks.length, 1);
  assert.equal(watermarks[0].height, 302);
  assert.equal(watermarks[0].clearLagging, true);
  assert.equal(prunedCalls, 1);
});

test('createRapidSwapWsProcessor defers to rapid_swap_candidates with preserved block metrics when conditional /thorchain/tx fails', async () => {
  const candidates = [];
  const upserted = [];
  const processor = createRapidSwapWsProcessor({
    client: { query: async () => ({ rows: [] }) },
    getPriceIndex: async () => SAMPLE_PRICE_INDEX,
    resolveTx: async () => { throw new Error('thornode 503'); },
    upsertSwap: async (_c, row) => { upserted.push(row); },
    upsertCandidate: async (_c, hint, patch) => { candidates.push({ hint, patch }); }
  });

  const outcome = await processor.processBlock({
    block: { header: { height: '401', time: '2026-12-04T19:20:00.000Z' } },
    result_finalize_block: {
      events: [
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: 'TX_DEFER_1' },
            { key: 'pool', value: 'ZEC.ZEC' },
            { key: 'from', value: 'thor1defer' },
            { key: 'coin', value: '5000000 ZEC~ZEC' },
            { key: 'emit_asset', value: '1000000000 THOR.RUNE' },
            { key: 'liquidity_fee_in_rune', value: '9999' },
            { key: 'swap_slip', value: '18' },
            { key: 'streaming_swap_quantity', value: '3' },
            { key: 'streaming_swap_count', value: '2' },
            { key: 'memo', value: '=:AVAX~AVAX:thor1defer:100/0/3:dx:25' },
            { key: 'stable_reserve', value: 'false' }
          ]
        },
        {
          type: 'streaming_swap',
          attributes: [
            { key: 'tx_id', value: 'TX_DEFER_1' },
            { key: 'interval', value: '0' },
            { key: 'quantity', value: '3' },
            { key: 'count', value: '3' },
            { key: 'last_height', value: '401' },
            { key: 'deposit', value: '15000000 ZEC~ZEC' },
            { key: 'in', value: '10000000 ZEC~ZEC' },
            { key: 'out', value: '99000000 AVAX~AVAX' },
            { key: 'failed_swaps', value: '0' }
          ]
        }
      ]
    }
  });

  assert.equal(outcome.ingested, 0);
  assert.equal(outcome.deferred, 1);
  assert.equal(upserted.length, 0);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].patch.status, 'pending');
  assert.equal(candidates[0].hint.raw_hint.liquidity_fee_base, '9999');
  assert.equal(candidates[0].hint.raw_hint.swap_slip_bps, '18');
  assert.equal(candidates[0].hint.raw_hint.affiliate, 'dx');
});

test('createRapidSwapWsProcessor tracks contiguous_since_height and contiguous_through_height across healed and unhealed gaps', async () => {
  const watermarks = [];
  let failAtHeight = 0;

  const processor = createRapidSwapWsProcessor({
    client: { query: async () => ({ rows: [] }) },
    getPriceIndex: async () => SAMPLE_PRICE_INDEX,
    resolveTx: async () => null,
    advanceWatermark: async (_client, info) => { watermarks.push(info); },
    rpcRequest: async (_path, params) => {
      if (params.height === failAtHeight) {
        throw new Error(`rpc unavailable at ${params.height}`);
      }
      return { result: { height: String(params.height), finalize_block_events: [] } };
    }
  });

  const emptyBlock = (height) => ({
    block: { header: { height: String(height), time: '2026-12-04T20:00:00.000Z' } },
    result_finalize_block: { events: [] }
  });

  assert.equal(processor.getStats().contiguous_since_height, null);
  assert.equal(processor.getStats().contiguous_through_height, null);

  // First accepted block initializes span
  await processor.processBlock(emptyBlock(500));
  assert.equal(processor.getStats().contiguous_since_height, 500);
  assert.equal(processor.getStats().contiguous_through_height, 500);

  // Consecutive block advances contiguous_through_height
  await processor.processBlock(emptyBlock(501));
  assert.equal(processor.getStats().contiguous_since_height, 500);
  assert.equal(processor.getStats().contiguous_through_height, 501);

  // Duplicate/out-of-order block does not break or regress contiguous span
  await processor.processBlock(emptyBlock(501));
  assert.equal(processor.getStats().contiguous_since_height, 500);
  assert.equal(processor.getStats().contiguous_through_height, 501);

  // Healed reconnect gap (502..504) with updateWatermark: false preserves contiguous_since_height and does not jump DB watermark
  await processor.repairGap({ fromHeight: 502, toHeight: 504, updateWatermark: false });
  await processor.processBlock(emptyBlock(505));
  assert.equal(processor.getStats().contiguous_since_height, 500);
  assert.equal(processor.getStats().contiguous_through_height, 505);
  assert.equal(watermarks.length, 0);

  // Unhealed disconnect gap where repair fails midway (507 throws), followed by block 509, resets span to [509..509]
  failAtHeight = 507;
  await assert.rejects(
    () => processor.repairGap({ fromHeight: 506, toHeight: 508, updateWatermark: false }),
    /rpc unavailable at 507/
  );
  assert.equal(processor.getStats().contiguous_since_height, 500);
  assert.equal(processor.getStats().contiguous_through_height, 506);

  await processor.processBlock(emptyBlock(509));
  assert.equal(processor.getStats().contiguous_since_height, 509);
  assert.equal(processor.getStats().contiguous_through_height, 509);

  // Direct large unrepaired jump (e.g. > maxBlocks) resets span to new height
  await processor.processBlock(emptyBlock(700));
  assert.equal(processor.getStats().contiguous_since_height, 700);
  assert.equal(processor.getStats().contiguous_through_height, 700);
});

test('live processBlock emits post-commit compact rapid_swap_preview (<800B, no memo) while repairGap emits a single model_ready hint (H6)', async () => {
  const sequence = [];
  const notifyQueries = [];
  const longMemo = `=:BTC.BTC:bc1dest:0/0/4:dx:50:${'x'.repeat(900)}`;
  const client = {
    query: async (sql, params = []) => {
      if (sql.includes('pg_notify')) {
        sequence.push(`notify:${JSON.parse(params[1]).event}`);
        notifyQueries.push({ channel: params[0], payload: JSON.parse(params[1]), raw: params[1] });
      }
      return { rows: [] };
    }
  };

  const singleBlockRapid = (height, txId) => ({
    block: { header: { height: String(height), time: '2026-12-05T12:00:00.000Z' } },
    result_finalize_block: {
      events: [
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: txId },
            { key: 'pool', value: 'ZEC.ZEC' },
            { key: 'from', value: 'thor1live' },
            { key: 'coin', value: '100000000 ZEC~ZEC' },
            { key: 'emit_asset', value: '20000000000 THOR.RUNE' },
            { key: 'liquidity_fee_in_rune', value: '1000' },
            { key: 'swap_slip', value: '10' },
            { key: 'streaming_swap_quantity', value: '3' },
            { key: 'streaming_swap_count', value: '1' },
            { key: 'memo', value: longMemo },
            { key: 'stable_reserve', value: 'false' }
          ]
        },
        {
          type: 'streaming_swap',
          attributes: [
            { key: 'tx_id', value: txId },
            { key: 'interval', value: '0' },
            { key: 'quantity', value: '3' },
            { key: 'count', value: '3' },
            { key: 'last_height', value: String(height) },
            { key: 'deposit', value: '300000000 ZEC~ZEC' },
            { key: 'in', value: '300000000 ZEC~ZEC' },
            { key: 'out', value: '60000000000 THOR.RUNE' },
            { key: 'failed_swaps', value: '' }
          ]
        }
      ]
    }
  });

  const processor = createRapidSwapWsProcessor({
    client,
    livePreviewEnabled: true,
    liveModelHintsEnabled: true,
    getPriceIndex: async () => SAMPLE_PRICE_INDEX,
    resolveTx: async () => null,
    upsertSwap: async () => { sequence.push('persistSwap'); },
    advanceWatermark: async () => {},
    pruneCandidates: async () => 0,
    rpcRequest: async (_path, params) => ({
      result: {
        height: String(params.height),
        finalize_block_events: singleBlockRapid(params.height, `TX_REPAIR_${params.height}`).result_finalize_block.events
      }
    })
  });

  // 1. Live processBlock emits rapid_swap_preview strictly AFTER persistSwap, without memo, < 800 B
  await processor.processBlock(singleBlockRapid(800, 'TX_LIVE_PREVIEW_1'));
  assert.deepEqual(sequence, ['persistSwap', 'notify:rapid_swap_preview']);
  assert.equal(notifyQueries.length, 1);
  assert.equal(notifyQueries[0].channel, 'boonetools_model_revisions');
  assert.equal(notifyQueries[0].payload.event, 'rapid_swap_preview');
  assert.equal(notifyQueries[0].payload.height, 800);
  assert.equal(notifyQueries[0].payload.swap.tx_id, 'TX_LIVE_PREVIEW_1');
  assert.equal(notifyQueries[0].payload.swap.memo, undefined);
  assert.ok(Buffer.byteLength(notifyQueries[0].raw, 'utf8') < 800);

  // Also verify compact builder directly strips memo & stays < 800 B
  const compact = buildCompactRapidSwapPreviewRow({
    tx_id: 'A'.repeat(64),
    action_height: 28_900_000,
    action_date: '2026-12-05T12:00:00Z',
    observed_at: '2026-12-05T12:00:06Z',
    memo: longMemo,
    source_asset: 'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7',
    target_asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48',
    leg_volume_usd: 12345.67,
    route_volume_usd: 12345.67,
    streaming_quantity: 10,
    streaming_count: 10,
    blocks_used: 2,
    affiliate: 'dx'
  });
  assert.equal(compact.memo, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(compact), 'utf8') < 800);

  // 2. repairGap across 2 blocks with 2 new swaps emits ZERO rapid_swap_preview hints
  // and ONE single model_ready hint for rapid-swaps-summary:v1 after commits
  notifyQueries.length = 0;
  sequence.length = 0;
  const repaired = await processor.repairGap({ fromHeight: 801, toHeight: 802, updateWatermark: false });
  assert.equal(repaired.ingested, 2);
  assert.deepEqual(sequence, ['persistSwap', 'persistSwap', 'notify:model_ready']);
  assert.equal(notifyQueries.length, 1);
  assert.equal(notifyQueries[0].payload.event, 'model_ready');
  assert.equal(notifyQueries[0].payload.model, 'rapid-swaps-summary:v1');
  assert.equal(notifyQueries[0].payload.height, 802);
  assert.equal(notifyQueries[0].payload.meta.origin, 'repair_gap');
  assert.equal(notifyQueries[0].payload.meta.ingested, 2);

  // 3. Disabling livePreviewEnabled suppresses rapid_swap_preview on live processBlock
  const disabledNotifies = [];
  const disabledProcessor = createRapidSwapWsProcessor({
    client: {
      query: async (sql, params = []) => {
        if (sql.includes('pg_notify')) disabledNotifies.push(params);
        return { rows: [] };
      }
    },
    livePreviewEnabled: false,
    getPriceIndex: async () => SAMPLE_PRICE_INDEX,
    resolveTx: async () => null,
    upsertSwap: async () => {}
  });
  await disabledProcessor.processBlock(singleBlockRapid(803, 'TX_LIVE_DISABLED'));
  assert.equal(disabledNotifies.length, 0);
});

test('createRapidSwapWsProcessor resolves failed-subswap-0 THOR L1 swaps from block.data.txs and skips lookups when sub-swap 0 succeeded', async () => {
  const upserted = [];
  const candidates = [];
  const lookedUp = [];
  const rawTxBytes = Buffer.from('mock-thor-msg-deposit-bytes-for-failed-subswap-0', 'utf8');
  const rawTxB64 = rawTxBytes.toString('base64');
  const txHashFromBlock = createHash('sha256').update(rawTxBytes).digest('hex').toUpperCase();

  const processor = createRapidSwapWsProcessor({
    client: { query: async () => ({ rows: [] }) },
    getPriceIndex: async () => SAMPLE_PRICE_INDEX,
    resolveTx: async (txId) => {
      lookedUp.push(txId);
      throw new Error(`Unexpected /thorchain/tx lookup for ${txId}`);
    },
    upsertSwap: async (_client, row) => { upserted.push(row); },
    upsertCandidate: async (_client, hint) => { candidates.push(hint); }
  });

  // Block 900:
  // 1) MsgDeposit txHashFromBlock arrives in block.data.txs (sub-swaps 0 & 1 fail in block 900 -> no swap event yet)
  // 2) TX_NONZERO_FAIL executes sub-swap 0 (streaming_swap_count = 1) cleanly in block 900
  await processor.processBlock({
    block: {
      header: { height: '900', time: '2026-12-14T03:00:00.000Z' },
      data: { txs: [rawTxB64] }
    },
    result_finalize_block: {
      tx_results: [{ code: 0 }],
      events: [
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: 'TX_NONZERO_FAIL' },
            { key: 'pool', value: 'ZEC.ZEC' },
            { key: 'from', value: 'thor1arb' },
            { key: 'coin', value: '5000000 ZEC~ZEC' },
            { key: 'emit_asset', value: '1000000000 THOR.RUNE' },
            { key: 'liquidity_fee_in_rune', value: '5000' },
            { key: 'swap_slip', value: '10' },
            { key: 'streaming_swap_quantity', value: '3' },
            { key: 'streaming_swap_count', value: '1' },
            { key: 'memo', value: '=:AVAX~AVAX:thor1arb:100/0/3' },
            { key: 'stable_reserve', value: 'false' }
          ]
        }
      ]
    }
  });

  // Block 901:
  // 1) txHashFromBlock executes sub-swap 2 (count=3) and completes with failed_swaps="0, 1" -> 3/3 in 2 blks (RAPID, 0 lookups!)
  // 2) TX_NONZERO_FAIL finishes with failed_swaps="1" (sub-swap 0 succeeded at 900) -> 3/3 in 2 blks (RAPID, 0 lookups!)
  const outcome = await processor.processBlock({
    block: { header: { height: '901', time: '2026-12-14T03:00:06.000Z' } },
    result_finalize_block: {
      events: [
        {
          type: 'swap',
          attributes: [
            { key: 'id', value: txHashFromBlock },
            { key: 'pool', value: 'ZEC.ZEC' },
            { key: 'from', value: 'thor1arb' },
            { key: 'coin', value: '5000000 ZEC~ZEC' },
            { key: 'emit_asset', value: '1000000000 THOR.RUNE' },
            { key: 'liquidity_fee_in_rune', value: '5000' },
            { key: 'swap_slip', value: '10' },
            { key: 'streaming_swap_quantity', value: '3' },
            { key: 'streaming_swap_count', value: '3' },
            { key: 'memo', value: '=:AVAX~AVAX:thor1arb:100/0/3' },
            { key: 'stable_reserve', value: 'false' }
          ]
        },
        {
          type: 'streaming_swap',
          attributes: [
            { key: 'tx_id', value: txHashFromBlock },
            { key: 'interval', value: '0' },
            { key: 'quantity', value: '3' },
            { key: 'count', value: '3' },
            { key: 'last_height', value: '901' },
            { key: 'deposit', value: '15000000 ZEC~ZEC' },
            { key: 'in', value: '5000000 ZEC~ZEC' },
            { key: 'out', value: '50000000 AVAX~AVAX' },
            { key: 'failed_swaps', value: '0, 1' }
          ]
        },
        {
          type: 'streaming_swap',
          attributes: [
            { key: 'tx_id', value: 'TX_NONZERO_FAIL' },
            { key: 'interval', value: '0' },
            { key: 'quantity', value: '3' },
            { key: 'count', value: '3' },
            { key: 'last_height', value: '901' },
            { key: 'deposit', value: '15000000 ZEC~ZEC' },
            { key: 'in', value: '10000000 ZEC~ZEC' },
            { key: 'out', value: '99000000 AVAX~AVAX' },
            { key: 'failed_swaps', value: '1' }
          ]
        }
      ]
    }
  });

  assert.equal(lookedUp.length, 0);
  assert.equal(candidates.length, 0);
  assert.equal(outcome.ingested, 2);
  assert.equal(upserted.length, 2);
  assert.equal(upserted[0].tx_id, txHashFromBlock);
  assert.equal(upserted[0].action_height, 900);
  assert.equal(upserted[0].action_date, '2026-12-14T03:00:00.000Z');
  assert.equal(upserted[0].blocks_used, 2);
  assert.equal(upserted[1].tx_id, 'TX_NONZERO_FAIL');
  assert.equal(upserted[1].action_height, 900);
  assert.equal(upserted[1].blocks_used, 2);
});

test('createRapidSwapWsProcessor stops issuing /thorchain/tx lookups for the rest of a block after a cooldown or 429 error', async () => {
  const lookedUp = [];
  const candidates = [];
  const processor = createRapidSwapWsProcessor({
    client: { query: async () => ({ rows: [] }) },
    getPriceIndex: async () => SAMPLE_PRICE_INDEX,
    resolveTx: async (txId) => {
      lookedUp.push(txId);
      throw Object.assign(new Error('Provider global:gateway.liquify.com is cooling down'), {
        name: 'ProviderCooldownError',
        skipProvider: true
      });
    },
    upsertSwap: async () => {},
    upsertCandidate: async (_client, hint) => { candidates.push(hint); }
  });

  const makeUntrackedSwap = (id) => ([
    {
      type: 'swap',
      attributes: [
        { key: 'id', value: id },
        { key: 'pool', value: 'ZEC.ZEC' },
        { key: 'from', value: 'thor1arb' },
        { key: 'coin', value: '5000000 ZEC~ZEC' },
        { key: 'emit_asset', value: '1000000000 THOR.RUNE' },
        { key: 'liquidity_fee_in_rune', value: '5000' },
        { key: 'swap_slip', value: '10' },
        { key: 'streaming_swap_quantity', value: '3' },
        { key: 'streaming_swap_count', value: '3' },
        { key: 'memo', value: '=:AVAX~AVAX:thor1arb:100/0/3' },
        { key: 'stable_reserve', value: 'false' }
      ]
    },
    {
      type: 'streaming_swap',
      attributes: [
        { key: 'tx_id', value: id },
        { key: 'interval', value: '0' },
        { key: 'quantity', value: '3' },
        { key: 'count', value: '3' },
        { key: 'last_height', value: '950' },
        { key: 'deposit', value: '15000000 ZEC~ZEC' },
        { key: 'in', value: '5000000 ZEC~ZEC' },
        { key: 'out', value: '50000000 AVAX~AVAX' },
        { key: 'failed_swaps', value: '0, 1' }
      ]
    }
  ]);

  const outcome = await processor.processBlock({
    block: { header: { height: '950', time: '2026-12-14T03:05:00.000Z' } },
    result_finalize_block: {
      events: [...makeUntrackedSwap('TX_BURST_1'), ...makeUntrackedSwap('TX_BURST_2'), ...makeUntrackedSwap('TX_BURST_3')]
    }
  });

  assert.deepEqual(lookedUp, ['TX_BURST_1']);
  assert.equal(outcome.deferred, 3);
  assert.equal(candidates.length, 3);
  assert.equal(processor.getStats().thornode_tx_lookups, 1);
});
