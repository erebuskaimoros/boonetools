import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import {
  decodedEventText, parseFinancialSwapCandidates, readFinancialSwapLedgerDay,
  reconcileStaleIncompleteSwaps, verifyFinancialSwapCandidates
} from '../src/shared/financials-swap-candidates.js';
import { parseFinancialRevshareBlock, saveFinancialRewardBlocks } from '../src/shared/financials-reward-source.js';
import { readFinancialDay, refreshFinancialDayQueue } from '../src/shared/financials-day-detail.js';

// 2026-10-27's $416K BTC.BTC -> ETH.ETH streaming swap (96 sub-swaps, one per
// block) was missing from production's top ten after the Midgard actions scan
// stalled. Its finalized events reached the block listener all along.
const TX = '47086B4A29E5817F4AEC574BEFB836AF220800BCF32B2991E1AF1E5A8C5ACA00';
const day = '2026-10-27', dayEnd = Date.parse('2026-10-28T00:00:00Z');
const databaseUrl = process.env.ACQUISITION_TEST_DATABASE_URL;
const postgres = { skip: !databaseUrl };

const event = (type, attributes) => ({ type,
  attributes: Object.entries(attributes).map(([key, value]) => ({ key, value, index: true })) });
const leg = (pool, coin, emit, fee, count, target = '0') => event('swap', { pool, swap_target: target, swap_slip: '10',
  liquidity_fee: '0', liquidity_fee_in_rune: fee, emit_asset: emit, streaming_swap_quantity: '96',
  streaming_swap_count: String(count), pool_slip: '3', stable_reserve: 'false', id: TX, chain: 'BTC',
  from: 'bc1qhsq34lp2zm6hfljnknv3l0a9e86sjywzljsyxx', to: 'bc1qrqrefwzvtv50r539hn7umufj84gm2xx9vz7ykw', coin,
  memo: '=:e:0x3a0c6489be9062a57966a2ad847124b5c781ebc0:17543329694/1/0', mode: 'EndBlock' });
const firstBlock = { height: 28420088, time: '2026-10-27T13:29:41.447725513Z', events: [
  leg('BTC.BTC', '5386042 BTC.BTC', '690494480727 THOR.RUNE', '691185666', 1),
  leg('ETH.ETH', '690494480727 THOR.RUNE', '184811856 ETH.ETH', '691529251', 1, '182743029')] };
const lastBlock = { height: 28420183, time: '2026-10-27T13:39:26.829838821Z', events: [
  leg('BTC.BTC', '5386041 BTC.BTC', '690231627566 THOR.RUNE', '690922550', 96),
  leg('ETH.ETH', '690231627566 THOR.RUNE', '184452906 ETH.ETH', '690459552', 96, '14120528'),
  event('streaming_swap', { tx_id: TX, interval: '1', quantity: '96', count: '96', last_height: '28420183',
    deposit: '517060000 BTC.BTC', in: '517060000 BTC.BTC', out: '17713662072 ETH.ETH',
    failed_swaps: '', failed_swap_reasons: '' })] };
const observe = block => ({ ...parseFinancialRevshareBlock({ result: { height: String(block.height),
  finalize_block_events: block.events } }, block.height), blockTime: block.time, source: 'thorchain-rpc:rev_share.payout' });

const midgard = status => async route => {
  assert.equal(new URL(route, 'https://example.test').searchParams.get('txid'), TX);
  return { actions: [{ type: 'swap', status, date: String(BigInt(Date.parse('2026-10-27T13:29:41Z')) * 1000000n),
    pools: ['BTC.BTC', 'ETH.ETH'], in: [{ txID: TX, coins: [{ asset: 'BTC.BTC', amount: '517060000' }] }],
    out: status === 'success' ? [{ coins: [{ asset: 'ETH.ETH', amount: '17713662072' }] }] : [],
    metadata: { swap: { inPriceUSD: '80469.7', liquidityFee: '138314302000', isStreamingSwap: true } } }] };
};
const storedDay = through => ({ day, through: new Date(through).toISOString(), observedAt: new Date(through).toISOString(),
  swaps: [{ txId: 'STALE', timestamp: '2026-10-27T01:00:00.000Z', inputAsset: 'BTC.BTC', inputAmount: 1,
    outputAsset: 'ETH.ETH', volumeUsd: 1, streaming: false }],
  pools: [], pendingSwaps: 0, unpricedSwaps: 0, excludedSwaps: [], exclusionsIncomplete: false });

async function withDatabase(run) {
  assert.match(new URL(databaseUrl).pathname, /^\/(?:boonetools_)?acquisition_test(?:_|$)/);
  const schema = `financials_swaps_${randomBytes(8).toString('hex')}`;
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`create schema "${schema}"`);
    await client.query(`set local search_path to "${schema}"`);
    await client.query("set local time zone 'Pacific/Honolulu'");
    for (const migration of ['051_pool_analysis.sql', '066_pool_analysis_intraday_snapshots.sql',
      '067_financials_reward_accounting.sql', '068_financials_day_details.sql',
      '072_financials_background_rosters.sql', '073_financials_swap_candidates.sql', '074_financials_swap_fees.sql',
      '075_financials_local_fee_rankings.sql', '076_financials_fee_candidates.sql', '077_financials_pool_swap_fees.sql',
      '078_financials_verification_pause.sql', '084_financials_ws_intraday.sql', '087_financials_ledger_swap_days.sql']) {
      const sql = await readFile(new URL(`../migrations/${migration}`, import.meta.url), 'utf8');
      await client.query(sql.replace(/^\s*(begin|commit);\s*$/gim, '').replaceAll('public.', ''));
    }
    // The ledger owns every UTC day that starts after it began recording.
    await client.query(`update financials_swap_ledger set started_at = '2026-10-26T00:00:00Z', fee_started_at = '2026-10-26T00:00:00Z'`);
    await client.query("insert into pool_analysis_daily(asset,day,rune_price_usd) values ('BTC.BTC','2026-10-27',0.5)");
    await run(client);
  } finally { await client.query('rollback'); await client.end(); }
}

const byTx = rows => [...rows].sort((a, b) => a.txId.localeCompare(b.txId));

test('a stream records every block fee, with input valuation at its first and last block', () => {
  assert.deepEqual(parseFinancialSwapCandidates(firstBlock.events), [{ txId: TX, inputAsset: 'BTC.BTC',
    inputE8: '517060032', runeValueE8: '66353823973728', outputAsset: 'ETH.ETH', streaming: true, started: true, complete: false,
    feeRuneE8: '1382714917', swappedRuneE8: '691185666393' }]);
  assert.deepEqual(parseFinancialSwapCandidates(lastBlock.events), [{ txId: TX, inputAsset: 'BTC.BTC',
    inputE8: '517060000', runeValueE8: '66328573021070', outputAsset: 'ETH.ETH', streaming: true, started: false, complete: true,
    feeRuneE8: '1381382102', swappedRuneE8: '690922550116' }]);
  const middle = leg('BTC.BTC', '5386040 BTC.BTC', '690000000000 THOR.RUNE', '690000000', 50);
  assert.equal(parseFinancialSwapCandidates([middle])[0].feeRuneE8, '690000000', 'intermediate sub-swaps contribute fees');
  assert.equal(parseFinancialSwapCandidates([middle])[0].swappedRuneE8, '690690000000', 'input-side X->RUNE leg tracks executed RUNE notional');
  const runeIn = event('swap', { pool: 'ETH.ETH', coin: '1000000000000 THOR.RUNE', emit_asset: '250000000 ETH.ETH',
    liquidity_fee_in_rune: '1000000000', streaming_swap_quantity: '1', streaming_swap_count: '1', id: 'runein' });
  assert.deepEqual(parseFinancialSwapCandidates([runeIn]), [{ txId: 'RUNEIN', inputAsset: 'THOR.RUNE',
    inputE8: '1000000000000', runeValueE8: '1000000000000', outputAsset: 'ETH.ETH', streaming: false, started: true, complete: true,
    feeRuneE8: '1000000000', swappedRuneE8: '1000000000000' }]);
  // A completion whose own final sub-swap failed uses another swap's rate for the same asset in that block.
  const other = event('swap', { pool: 'BTC.BTC', coin: '100000000 BTC.BTC', emit_asset: '1000000000000 THOR.RUNE',
    liquidity_fee_in_rune: '0', streaming_swap_quantity: '1', streaming_swap_count: '1', id: 'other' });
  const partial = event('streaming_swap', { tx_id: 'partial', interval: '1', quantity: '4', count: '4',
    deposit: '200000000 BTC.BTC', in: '150000000 BTC.BTC', out: '1000000000 ETH.ETH', failed_swaps: '3', failed_swap_reasons: '' });
  assert.deepEqual(byTx(parseFinancialSwapCandidates([other, partial])), [
    { txId: 'OTHER', inputAsset: 'BTC.BTC', inputE8: '100000000', runeValueE8: '1000000000000', outputAsset: 'THOR.RUNE',
      streaming: false, started: true, complete: true, feeRuneE8: '0', swappedRuneE8: '1000000000000' },
    { txId: 'PARTIAL', inputAsset: 'BTC.BTC', inputE8: '200000000', runeValueE8: '2000000000000', outputAsset: 'ETH.ETH',
      streaming: true, started: false, complete: true, feeRuneE8: '0', swappedRuneE8: '0' }]);
});

test('arrival order does not matter: the start dates a stream and its completion sizes it', postgres, async () => {
  for (const order of [[firstBlock, lastBlock], [lastBlock, firstBlock]]) {
    await withDatabase(async client => {
      for (const block of order) await saveFinancialRewardBlocks(client, [observe(block)]);
      const { rows } = await client.query(`select tx_id, day::text, first_height::text, first_seen_at, completed_at,
        input_e8::text, started, complete from financials_swap_candidates`);
      assert.deepEqual(rows.map(row => [row.tx_id, row.day, row.first_height, row.first_seen_at.toISOString(),
        row.completed_at.toISOString(), row.input_e8, row.started, row.complete]),
      [[TX, '2026-10-27', '28420088', '2026-10-27T13:29:41.447Z', '2026-10-27T13:39:26.829Z', '517060000', true, true]]);
    });
  }
});

test('the stream ledger ranks a swap the Midgard actions scan never saw', postgres, async () => {
  await withDatabase(async client => {
    await saveFinancialRewardBlocks(client, [observe(firstBlock), observe(lastBlock)]);
    await client.query('insert into financials_day_rankings (day, payload_json) values ($1, $2)', [day, storedDay(dayEnd)]);
    const at = dayEnd + 3600_000;
    await verifyFinancialSwapCandidates(client, { getJson: midgard('success'), now: () => at });
    const detail = await readFinancialDay(day, { client, now: () => at });
    assert.deepEqual(detail.swaps.map(row => [row.txId, row.inputAsset, row.inputAmount, row.outputAsset, row.streaming, row.timestamp]),
      [[TX, 'BTC.BTC', 5.1706, 'ETH.ETH', true, '2026-10-27T13:29:41.447Z']]);
    assert.ok(Math.abs(detail.swaps[0].volumeUsd - 5.1706 * 80469.7) < 0.01);
    assert.equal(detail.pendingSwaps, 0);
  });
});

test('an in-progress stream is disclosed from its start without a Midgard lookup, then ranks once it completes', postgres, async () => {
  await withDatabase(async client => {
    const early = Date.parse('2026-10-27T13:35:00Z');
    await saveFinancialRewardBlocks(client, [observe(firstBlock)]);
    await client.query('insert into financials_day_rankings (day, payload_json) values ($1, $2)', [day, storedDay(early)]);
    let lookups = 0;
    await verifyFinancialSwapCandidates(client, { getJson: async () => { lookups++; return { actions: [] }; }, now: () => early });
    assert.equal(lookups, 0, 'an unfinished stream costs no Midgard request');
    let detail = await readFinancialDay(day, { client, now: () => early });
    assert.deepEqual(detail.swaps, []);
    assert.equal(detail.pendingSwaps, 1);
    assert.deepEqual(detail.excludedSwaps, [{ txId: TX, kind: 'pending' }]);
    await saveFinancialRewardBlocks(client, [observe(lastBlock)]);
    const later = Date.parse('2026-10-27T13:50:00Z');
    await verifyFinancialSwapCandidates(client, { getJson: midgard('success'), now: () => later });
    detail = await readFinancialDay(day, { client, now: () => later });
    assert.deepEqual(detail.swaps.map(row => row.txId), [TX]);
    assert.equal(detail.pendingSwaps, 0);
  });
});

test('decodedEventText preserves short plaintext symbols and plaintext swap events preserve RUNE', () => {
  for (const plain of ['LTC', 'ZEC', 'dx', 'ej', 'BTC', 'ETH', 'AVAX', 'DOGE', 'GAIA', 'TRON', 'BASE', 'THOR']) {
    assert.equal(decodedEventText(plain), plain, `${plain} must not be corrupted as base64`);
  }
  assert.equal(decodedEventText(Buffer.from('swap').toString('base64')), 'swap');
  assert.equal(decodedEventText(Buffer.from('BTC.BTC').toString('base64')), 'BTC.BTC');
  assert.equal(decodedEventText(Buffer.from('0').toString('base64')), '0');
  const plainSwap = event('swap', {
    id: 'RUNETX', pool: 'LTC.LTC', chain: 'LTC', affiliate: 'dx', memo: 'RUNE',
    coin: '100000000 THOR.RUNE', emit_asset: '50000000 LTC.LTC', liquidity_fee_in_rune: '1000000',
    streaming_swap_quantity: '1', streaming_swap_count: '1'
  });
  assert.deepEqual(parseFinancialSwapCandidates([plainSwap]), [{
    txId: 'RUNETX', inputAsset: 'THOR.RUNE', inputE8: '100000000', runeValueE8: '100000000',
    outputAsset: 'LTC.LTC', streaming: false, started: true, complete: true, feeRuneE8: '1000000', swappedRuneE8: '100000000'
  }]);
});

test('F6B prices WS-captured swaps at the same 15m/daily RUNE price with zero Midgard lookups and falls back on NULL legacy rows', postgres, async () => {
  await withDatabase(async client => {
    await saveFinancialRewardBlocks(client, [observe(firstBlock), observe(lastBlock)]);
    const at = Date.parse('2026-10-27T13:50:00Z');
    let midgardCalls = 0;
    const checked = await verifyFinancialSwapCandidates(client, {
      now: () => at,
      wsSwapPricing: true,
      getJson: async () => { midgardCalls++; return { actions: [] }; }
    });
    assert.equal(checked, 0);
    assert.equal(midgardCalls, 0, 'WS-priced candidate skips Midgard /actions?txid= completely');

    const ledger = await readFinancialSwapLedgerDay(client, day, at, { wsSwapPricing: true });
    assert.equal(ledger.pending.length, 0);
    assert.equal(ledger.swaps.length, 1);
    const swap = ledger.swaps[0];
    assert.equal(swap.txId, TX);
    assert.equal(swap.inputAsset, 'BTC.BTC');
    assert.equal(swap.outputAsset, 'ETH.ETH');
    assert.equal(swap.inputAmount, 5.1706);
    const expectedSwappedRune = (691185666393 + 690922550116) / 1e8;
    const expectedFeeRune = (1382714917 + 1381382102) / 1e8;
    assert.ok(Math.abs(swap.volumeUsd - expectedSwappedRune * 0.5) < 1e-6, 'volumeUsd uses swapped_rune_e8 * runePriceUsd without double-counting double-swap legs');
    assert.ok(Math.abs(swap.feeUsd - expectedFeeRune * 0.5) < 1e-6);
    assert.ok(Math.abs(swap.feeRate - expectedFeeRune / expectedSwappedRune) < 1e-9);

    // Legacy row with swapped_rune_e8 IS NULL cleanly falls back to F6A Midgard verification!
    await client.query('update financials_swap_candidates set swapped_rune_e8 = null where tx_id = $1', [TX]);
    const legacyLedger = await readFinancialSwapLedgerDay(client, day, at, { wsSwapPricing: true });
    assert.deepEqual(legacyLedger.pending, [TX]);
    assert.equal(legacyLedger.swaps.length, 0);
    const legacyChecked = await verifyFinancialSwapCandidates(client, {
      now: () => at,
      wsSwapPricing: true,
      getJson: midgard('success')
    });
    assert.equal(legacyChecked, 1, 'legacy row with NULL swapped_rune_e8 falls back to Midgard verification');
  });
});

test('a cold ledger-covered day serves swaps immediately from the block ledger without Midgard scans', postgres, async () => {
  await withDatabase(async client => {
    await saveFinancialRewardBlocks(client, [observe(firstBlock), observe(lastBlock)]);
    const at = Date.parse('2026-10-27T13:50:00Z');
    await verifyFinancialSwapCandidates(client, { getJson: midgard('success'), now: () => at });
    // No pre-existing financials_day_rankings payload_json row!
    const detail = await readFinancialDay(day, { client, now: () => at });
    assert.equal(detail.loading, false);
    assert.equal(detail.refreshing, false);
    assert.equal(detail.swapSource, 'finalized-block-ledger');
    assert.deepEqual(detail.swaps.map(row => row.txId), [TX]);
    assert.equal(detail.pendingSwaps, 0);
  });
});

test('the collector makes zero Midgard requests for a day the stream ledger covers', async () => {
  const at = Date.parse('2026-10-27T12:10:00Z');
  const routes = [];
  const client = { query: async sql => {
    if (/financials_swap_ledger/.test(sql)) return { rows: [{ started_at: new Date('2026-10-26T00:00:00Z') }] };
    if (sql.trimStart().startsWith('select')) return { rows: [{ day, state_json: null, payload_json: null, background: true }] };
    return { rows: [] };
  } };
  await refreshFinancialDayQueue(client, { now: () => at, maxRequests: 10, getJson: async route => {
    routes.push(route.split('?')[0]);
    return assert.fail(`unexpected provider request ${route}`);
  } });
  assert.deepEqual(routes, []);
});

test('parseFinancialRevshareBlock captures successful tx streaming_swap completions without pulling tx revshare or failed txs', () => {
  const cancelEvent = event('streaming_swap', {
    tx_id: TX, interval: '14400', quantity: '24', count: '10', last_height: '28988170',
    deposit: '500000000000 TRON.USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T',
    in: '208333333338 TRON.USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T',
    out: '788436380800 TRON.TRX'
  });
  const failedCancel = event('streaming_swap', {
    tx_id: 'FAILEDTX', interval: '14400', quantity: '10', count: '1',
    deposit: '100000000 BTC.BTC', in: '0 BTC.BTC', out: ''
  });
  const parsed = parseFinancialRevshareBlock({
    result: {
      height: '28988498',
      finalize_block_events: [],
      txs_results: [
        { code: 0, events: [cancelEvent, event('rev_share', { payout: '999999' })] },
        { code: 5, events: [failedCancel] }
      ]
    }
  }, 28988498);
  assert.equal(parsed.revshareE8, '0', 'REVSHARE must remain strictly finalized-block-only');
  assert.equal(parsed.swapCandidates.length, 1);
  assert.equal(parsed.swapCandidates[0].txId, TX);
  assert.equal(parsed.swapCandidates[0].complete, true);
  assert.equal(parsed.swapCandidates[0].feeRuneE8, '0');
  assert.equal(parsed.swapCandidates[0].swappedRuneE8, '0');

  // WebSocket NewBlock format (`result_finalize_block.tx_results`) works identically.
  const wsParsed = parseFinancialRevshareBlock({
    block: { header: { height: '28988498' } },
    result_finalize_block: { events: [], tx_results: [{ code: 0, events: [cancelEvent] }] }
  }, 28988498);
  assert.equal(wsParsed.swapCandidates.length, 1);
  assert.equal(wsParsed.swapCandidates[0].complete, true);
});

test('a cancelled limit swap in txs_results completes the row while preserving rune_value_e8, output_asset, and WS fees', postgres, async () => {
  await withDatabase(async client => {
    const cancelBlock = {
      ...parseFinancialRevshareBlock({
        result: {
          height: '28420200',
          finalize_block_events: [],
          txs_results: [{
            code: 0,
            events: [event('streaming_swap', {
              tx_id: TX, interval: '14400', quantity: '96', count: '1', last_height: '28420088',
              deposit: '517060000 BTC.BTC', in: '5386042 BTC.BTC', out: ''
            })]
          }]
        }
      }, 28420200),
      blockTime: '2026-10-27T14:00:00Z',
      source: 'thorchain-rpc:rev_share.payout'
    };
    await saveFinancialRewardBlocks(client, [observe(firstBlock), cancelBlock]);
    const { rows } = await client.query(
      `select complete, completed_at, rune_value_e8::text, output_asset, fee_rune_e8::text, swapped_rune_e8::text
         from financials_swap_candidates where tx_id = $1`,
      [TX]
    );
    assert.equal(rows[0].complete, true);
    assert.equal(rows[0].completed_at.toISOString(), '2026-10-27T14:00:00.000Z');
    assert.equal(rows[0].rune_value_e8, '66353823973728', 'cancel-only block must not zero existing rune_value_e8');
    assert.equal(rows[0].output_asset, 'ETH.ETH', 'empty cancel output must not erase known output_asset');
    assert.equal(rows[0].fee_rune_e8, '1382714917');
    assert.equal(rows[0].swapped_rune_e8, '691185666393');

    const ledger = await readFinancialSwapLedgerDay(client, day, Date.parse('2026-10-27T15:00:00Z'), { wsSwapPricing: true });
    assert.deepEqual(ledger.pending, []);
    assert.deepEqual(ledger.swaps.map(s => s.txId), [TX]);
  });
});

test('reconcileStaleIncompleteSwaps skips live open streams, fails closed on non-done txs, settles done ones, and invalidates daily rollups', postgres, async () => {
  await withDatabase(async client => {
    const OPEN_TX = 'OPENSTREAM111111111111111111111111111111111111111111111111111111';
    const NOT_DONE_TX = 'PENDINGTX2222222222222222222222222222222222222222222222222222222';
    // Seed 3 incomplete streams: TX (closed on-chain), OPEN_TX (still live), NOT_DONE_TX (status not done)
    await saveFinancialRewardBlocks(client, [observe(firstBlock)]);
    await client.query(
      `insert into financials_swap_candidates
         (tx_id, day, first_height, first_seen_at, input_asset, input_e8, rune_value_e8, output_asset,
          streaming, started, complete, fee_rune_e8, swapped_rune_e8)
       values
         ($1, '2026-10-27', 28420089, '2026-10-27T13:30:00Z', 'ETH.ETH', 100000000, 100000000, 'BTC.BTC', true, true, false, 1000000, 100000000),
         ($2, '2026-10-27', 28420090, '2026-10-27T13:31:00Z', 'ETH.ETH', 100000000, 100000000, 'BTC.BTC', true, true, false, 1000000, 100000000)`,
      [OPEN_TX, NOT_DONE_TX]
    );
    await client.query(
      `insert into financials_ledger_swap_days (day, window_start, window_end, payload_json, computed_at)
       values ('2026-10-27', '2026-10-27T00:00:00Z', '2026-10-28T00:00:00Z', '{"swaps":[]}'::jsonb, '2026-10-30T00:00:00Z')`
    );

    const calls = [];
    const at = Date.parse('2026-10-27T16:00:00Z');
    const result = await reconcileStaleIncompleteSwaps(client, {
      now: () => at,
      maxChecks: 10,
      getThornodeJson: async route => {
        calls.push(route);
        if (route === '/thorchain/swaps/streaming') return [{ tx_id: OPEN_TX }];
        if (route.endsWith(TX)) return { tx: { status: 'done' }, outbound_height: 28420088 };
        if (route.endsWith(NOT_DONE_TX)) return { tx: { status: 'pending' } };
        throw new Error(`unexpected route ${route}`);
      }
    });

    assert.equal(result.checked, 2);
    assert.equal(result.completed, 1);
    assert.deepEqual(result.invalidatedDays, ['2026-10-27']);
    assert.equal(calls.some(c => c.includes(OPEN_TX)), false, 'live open streaming swap must not trigger tx/details lookup');

    const { rows } = await client.query(
      'select tx_id, complete, next_check_at from financials_swap_candidates order by tx_id'
    );
    const byId = Object.fromEntries(rows.map(r => [r.tx_id, r]));
    assert.equal(byId[TX].complete, true);
    assert.equal(byId[OPEN_TX].complete, false);
    assert.equal(byId[NOT_DONE_TX].complete, false);
    assert.ok(byId[NOT_DONE_TX].next_check_at !== null, 'non-done tx receives retry backoff');

    const cached = await client.query("select count(*)::int as c from financials_ledger_swap_days where day = '2026-10-27'");
    assert.equal(cached.rows[0].c, 0, 'invalidated day rollup is cleared for rebuild');
  });
});
