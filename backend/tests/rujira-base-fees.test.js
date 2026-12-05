import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { RUJIRA_VS_CONTRACTS } from '../../shared/rujira-contracts.js';

function event(type, attrs) {
  return {
    type,
    attributes: Object.entries(attrs).map(([key, value]) => ({
      key,
      value: String(value)
    }))
  };
}

test('Rujira single and batch RPC requests fail over to NativeSwap on rate limits', async (t) => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { fetchRujiraBaseFeeRpcBlockResults, fetchRujiraBaseFeeRpcBlockResultsBatch } = await import('../src/shared/rujira-base-fees.js');
  const primary = 'https://gateway.liquify.com/chain/thorchain_rpc';
  const fallback = 'https://public-thorchain-rpc.nativeswap.io';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url);
    if (url.endsWith('/status')) return Response.json({ result: {
      node_info: { network: 'thorchain-1' }, sync_info: { earliest_block_height: '27984001',
        latest_block_height: '28280000', latest_block_time: new Date().toISOString(), catching_up: false }
    } });
    return url.startsWith(primary) ? new Response('rate limited', { status: 429 })
      : Response.json({ jsonrpc: '2.0', id: '28274900', result: { height: '28274900' } });
  });
  assert.equal((await fetchRujiraBaseFeeRpcBlockResults(28274900)).result.height, '28274900');
  const batch = await fetchRujiraBaseFeeRpcBlockResultsBatch([28274900]);
  assert.equal(batch[0].payload.result.height, '28274900');
  assert.deepEqual(calls, [`${fallback}/status`, `${primary}/block_results?height=28274900`, `${fallback}/block_results?height=28274900`, `${fallback}/`]);
});

function midgardAction(height, txId = `tx-${height}`) {
  return {
    height: String(height),
    date: '1785680000000000000',
    status: 'success',
    in: [{ txID: txId }],
    out: [],
    metadata: { swap: { memo: `=:THOR.RUNE:thor1dest:${height}` } }
  };
}

function createActionIngestClient({ syncState = null, maxHeight = 0 } = {}) {
  const queries = [];
  const savedStates = [];
  return {
    queries,
    savedStates,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('select sync_key') && sql.includes('from rujira_base_fee_sync_state')) {
        return { rows: syncState ? [syncState] : [] };
      }
      if (sql.includes('select greatest(')) {
        return { rows: [{ max_height: String(maxHeight) }] };
      }
      if (sql.includes('insert into "rujira_base_fee_sync_state"')) {
        savedStates.push({
          sync_key: params[0],
          next_page_token: params[1],
          complete: params[2],
          stats_json: JSON.parse(params[5])
        });
      }
      return { rows: [], rowCount: 1 };
    }
  };
}

test('parseRujiraBaseFeeBlock counts only memo-matched Rujira THORChain swap fees', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    RUJIRA_THORCHAIN_SWAP_CONTRACT,
    RUJI_SWAP_REVENUE_COLLECTOR,
    parseRujiraBaseFeeBlock
  } = await import('../src/shared/rujira-base-fees.js');

  const block = {
    result: {
      txs_results: [
        {
          events: [
            event('wasm-rujira-fin/trade', {
              _contract_address: 'thor1fincontract',
              offer: '100000000',
              bid: '200000000',
              side: 'quote'
            }),
            event('wasm-rujira-thorchain-swap/swap', {
              _contract_address: RUJIRA_THORCHAIN_SWAP_CONTRACT,
              amount: '100000000rune',
              memo: '=:BTC.BTC:thor1dest:0/1/1'
            })
          ]
        },
        {
          events: [
            event('wasm-rujira-revenue/run', {
              _contract_address: RUJI_SWAP_REVENUE_COLLECTOR,
              denom: 'rune'
            }),
            event('wasm-rujira-thorchain-swap/swap', {
              _contract_address: RUJIRA_THORCHAIN_SWAP_CONTRACT,
              amount: '200000000rune',
              memo: '=:ETH.ETH:thor1dest:0/1/1'
            })
          ]
        }
      ],
      finalize_block_events: [
        event('swap', {
          id: 'unrelated',
          from: 'thor1notrujira',
          to: 'thor1dest',
          pool: 'BTC.BTC',
          chain: 'THOR',
          coin: '100000000 THOR.RUNE',
          memo: '=:BTC.BTC:thor1dest:0/1/1',
          liquidity_fee_in_rune: '999'
        }),
        event('swap', {
          id: 'included',
          from: RUJIRA_THORCHAIN_SWAP_CONTRACT,
          to: 'thor1dest',
          pool: 'BTC.BTC',
          chain: 'THOR',
          coin: '100000000 THOR.RUNE',
          memo: '=:BTC.BTC:thor1dest:0/1/1',
          liquidity_fee_in_rune: '12345'
        }),
        event('swap', {
          id: 'excluded',
          from: RUJIRA_THORCHAIN_SWAP_CONTRACT,
          to: 'thor1dest',
          pool: 'ETH.ETH',
          chain: 'THOR',
          coin: '200000000 THOR.RUNE',
          memo: '=:ETH.ETH:thor1dest:0/1/1',
          liquidity_fee_in_rune: '67890'
        }),
        event('swap', {
          id: 'not-emitted-by-rujira',
          from: RUJIRA_THORCHAIN_SWAP_CONTRACT,
          to: 'thor1dest',
          pool: 'DOGE.DOGE',
          chain: 'THOR',
          coin: '300000000 THOR.RUNE',
          memo: '=:DOGE.DOGE:thor1dest:0/1/1',
          liquidity_fee_in_rune: '11111'
        })
      ]
    }
  };

  const parsed = parseRujiraBaseFeeBlock(123, block, {
    blockTime: '2026-05-18T00:00:00.000Z'
  });

  assert.equal(parsed.events.length, 2);

  const included = parsed.events.find((row) => row.swap_id === 'INCLUDED');
  assert.equal(included.included, true);
  assert.equal(included.classification, 'fin_base_layer_execution');
  assert.equal(included.liquidity_fee_rune, 0.00012345);

  const excluded = parsed.events.find((row) => row.swap_id === 'EXCLUDED');
  assert.equal(excluded.included, false);
  assert.equal(excluded.classification, 'ruji_swap_revenue_excluded');

  assert.equal(parsed.scan.final_rujira_swap_count, 3);
  assert.equal(parsed.scan.matched_event_count, 2);
  assert.equal(parsed.scan.included_event_count, 1);
  assert.equal(parsed.scan.excluded_event_count, 1);
});

test('saveParsedRujiraBaseFeeBlock skips empty websocket blocks by default', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { saveParsedRujiraBaseFeeBlock } = await import('../src/shared/rujira-base-fees.js');
  const queries = [];
  const client = {
    query: async (...args) => {
      queries.push(args);
      return { rows: [], rowCount: 0 };
    }
  };

  const parsed = await saveParsedRujiraBaseFeeBlock(client, 456, {
    result: {
      txs_results: [],
      finalize_block_events: []
    }
  }, {
    blockTime: '2026-05-18T00:00:00.000Z',
    source: 'ws'
  });

  assert.equal(parsed.events.length, 0);
  assert.equal(queries.length, 0);
});

test('JSON-RPC block batches preserve requested height order and isolate item errors', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { parseRujiraBaseFeeRpcBatchResponse } = await import('../src/shared/rujira-base-fees.js');
  const rows = parseRujiraBaseFeeRpcBatchResponse([
    { jsonrpc: '2.0', id: '102', result: { height: '102', txs_results: [] } },
    { jsonrpc: '2.0', id: '101', error: { code: -32603, message: 'height unavailable' } }
  ], [101, 102, 103]);

  assert.deepEqual(rows.map((row) => row.height), [101, 102, 103]);
  assert.match(rows[0].error.message, /height unavailable/);
  assert.equal(rows[1].payload.result.height, '102');
  assert.match(rows[2].error.message, /missing height 103/);
});

test('a one-height JSON-RPC batch accepts the server single-response shape', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { parseRujiraBaseFeeRpcBatchResponse } = await import('../src/shared/rujira-base-fees.js');
  const rows = parseRujiraBaseFeeRpcBatchResponse({
    jsonrpc: '2.0',
    id: '201',
    result: { height: '201', txs_results: [] }
  }, [201]);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].height, 201);
  assert.equal(rows[0].payload.result.height, '201');
});

test('generated-fee action ingestion scans forward from a durable floor without disturbing historical backfill', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { ingestRujiraBaseFeeActionPages } = await import('../src/shared/rujira-base-fees.js');
  const client = createActionIngestClient({
    maxHeight: 300,
    syncState: {
      next_page_token: 'history-cursor',
      complete: false,
      rate_limited_until: null,
      stats_json: {}
    }
  });
  const forwardRequests = [];
  const historyRequests = [];

  const result = await ingestRujiraBaseFeeActionPages(client, {
    maxPages: 1,
    headMaxPages: 2,
    headLookbackBlocks: 200,
    requestDelayMs: 0,
    fetchForwardPage: async (request) => {
      forwardRequests.push(request);
      if (request.fromHeight === 100) {
        return {
          actions: [midgardAction(200), midgardAction(150)],
          meta: { prevPageToken: 'forward-cursor' }
        };
      }
      return { actions: [], meta: { prevPageToken: '' } };
    },
    fetchPage: async (token) => {
      historyRequests.push(token);
      return {
        actions: [midgardAction(50)],
        meta: { nextPageToken: 'history-next' }
      };
    }
  });

  assert.deepEqual(forwardRequests, [
    { fromHeight: 100 },
    { prevPageToken: 'forward-cursor' }
  ]);
  assert.deepEqual(historyRequests, ['history-cursor']);
  assert.equal(result.head_refresh.max_height, 200);
  assert.equal(result.head_catchup.floor_height, 100);
  assert.equal(result.head_catchup.watermark_height, 200);
  assert.equal(result.head_catchup.next_page_token, '');
  assert.equal(result.head_catchup.complete, true);
  assert.equal(result.next_page_token, 'history-next');
  assert.equal(result.mode, 'backfill');
  assert.equal(client.savedStates.at(-1).next_page_token, 'history-next');
  assert.equal(client.savedStates.at(-1).stats_json.head_catchup.watermark_height, 200);
});

test('generated-fee head catch-up resumes its forward cursor and advances the watermark only on completion', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { ingestRujiraBaseFeeActionPages } = await import('../src/shared/rujira-base-fees.js');
  const client = createActionIngestClient({
    maxHeight: 300,
    syncState: {
      next_page_token: 'history-cursor',
      complete: false,
      rate_limited_until: null,
      stats_json: {
        head_catchup: {
          direction: 'forward',
          next_page_token: 'saved-forward-cursor',
          floor_height: 100,
          watermark_height: 80,
          max_height: 200,
          complete: false
        }
      }
    }
  });
  const forwardRequests = [];

  const result = await ingestRujiraBaseFeeActionPages(client, {
    maxPages: 0,
    headMaxPages: 1,
    requestDelayMs: 0,
    fetchForwardPage: async (request) => {
      forwardRequests.push(request);
      return {
        actions: [midgardAction(250)],
        meta: { prevPageToken: '' }
      };
    }
  });

  assert.deepEqual(forwardRequests, [{ prevPageToken: 'saved-forward-cursor' }]);
  assert.equal(result.head_catchup.floor_height, 100);
  assert.equal(result.head_catchup.next_page_token, '');
  assert.equal(result.head_catchup.complete, true);
  assert.equal(result.head_catchup.watermark_height, 250);
  assert.equal(result.next_page_token, 'history-cursor');
  assert.equal(client.savedStates.at(-1).next_page_token, 'history-cursor');
});

test('a forward scan that finds nothing newer moves its watermark up to Midgard\'s own height', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { ingestRujiraBaseFeeActionPages } = await import('../src/shared/rujira-base-fees.js');
  const dormant = () => createActionIngestClient({
    maxHeight: 9000,
    syncState: {
      next_page_token: '', complete: true, rate_limited_until: null,
      stats_json: { head_catchup: { direction: 'forward', next_page_token: 'stale-cursor',
        floor_height: 100, watermark_height: 100, max_height: 100, complete: false } }
    }
  });
  const run = (client, options) => ingestRujiraBaseFeeActionPages(client, {
    maxPages: 0, headMaxPages: 2, requestDelayMs: 0, ...options });

  // A contract with no swaps for weeks makes Midgard scan the whole gap on
  // every run; once the gap is verified empty the next scan starts near the tip.
  const client = dormant();
  const empty = await run(client, {
    fetchForwardPage: async () => ({ actions: [], meta: { prevPageToken: '' } }),
    fetchMidgardHeight: async () => 9000
  });
  assert.equal(empty.head_catchup.complete, true);
  assert.equal(empty.head_catchup.watermark_height, 8000);
  const requests = [];
  const resumed = createActionIngestClient({ maxHeight: 9000, syncState: {
    next_page_token: '', complete: true, rate_limited_until: null, stats_json: client.savedStates.at(-1).stats_json } });
  await run(resumed, {
    fetchForwardPage: async (request) => { requests.push(request); return { actions: [], meta: { prevPageToken: '' } }; },
    fetchMidgardHeight: async () => 9000
  });
  assert.deepEqual(requests, [{ fromHeight: 8000 }]);

  // Newer actions set the watermark themselves; Midgard's height is not asked for.
  let heightReads = 0;
  const active = await run(dormant(), {
    fetchForwardPage: async () => ({ actions: [midgardAction(250)], meta: { prevPageToken: '' } }),
    fetchMidgardHeight: async () => { heightReads += 1; return 9000; }
  });
  assert.equal(active.head_catchup.watermark_height, 250);
  assert.equal(heightReads, 0);

  // Without a verified Midgard height the watermark stays where it was.
  const unknown = await run(dormant(), {
    fetchForwardPage: async () => ({ actions: [], meta: { prevPageToken: '' } }),
    fetchMidgardHeight: async () => { throw new Error('health unavailable'); }
  });
  assert.equal(unknown.head_catchup.complete, true);
  assert.equal(unknown.head_catchup.watermark_height, 100);
});

test('generated-fee first run starts historical reverse paging independently', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { ingestRujiraBaseFeeActionPages } = await import('../src/shared/rujira-base-fees.js');
  const client = createActionIngestClient();
  const requestedTokens = [];
  const pages = new Map([
    ['', { actions: [midgardAction(20)], meta: { nextPageToken: 'page-2' } }],
    ['page-2', { actions: [midgardAction(10)], meta: { nextPageToken: 'page-3' } }]
  ]);

  const result = await ingestRujiraBaseFeeActionPages(client, {
    maxPages: 2,
    headMaxPages: 0,
    requestDelayMs: 0,
    fetchPage: async (token) => {
      requestedTokens.push(token);
      return pages.get(token);
    }
  });

  assert.deepEqual(requestedTokens, ['', 'page-2']);
  assert.equal(result.pages, 2);
  assert.equal(result.backfill.pages, 2);
  assert.equal(result.backfill.reused_head_page, false);
  assert.equal(result.next_page_token, 'page-3');
});

test('generated-fee forward refresh failure preserves both cursors and does not starve later job lanes', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { ingestRujiraBaseFeeActionPages } = await import('../src/shared/rujira-base-fees.js');
  const syncState = {
    next_page_token: 'history-cursor',
    complete: false,
    rate_limited_until: null,
      stats_json: {
        head_catchup: {
          direction: 'forward',
          next_page_token: 'forward-cursor',
          floor_height: 100,
          watermark_height: 90,
          complete: false
        }
      }
  };
  const client = createActionIngestClient({ syncState, maxHeight: 200 });

  const result = await ingestRujiraBaseFeeActionPages(client, {
    maxPages: 1,
    headMaxPages: 1,
    requestDelayMs: 0,
    fetchForwardPage: async () => {
      throw new Error('head unavailable');
    },
    fetchPage: async () => {
      throw new Error('historical paging should be skipped after the head failure');
    }
  });

  assert.equal(result.head_catchup.error, 'head unavailable');
  assert.equal(result.next_page_token, 'history-cursor');
  assert.equal(client.savedStates.length, 1);
  assert.equal(client.savedStates[0].next_page_token, 'history-cursor');
  assert.equal(client.savedStates[0].stats_json.head_catchup.next_page_token, 'forward-cursor');
  assert.equal(client.savedStates[0].stats_json.head_catchup.watermark_height, 90);
});

test('generated-fee historical page failure preserves completed forward progress', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { ingestRujiraBaseFeeActionPages } = await import('../src/shared/rujira-base-fees.js');
  const client = createActionIngestClient({
    maxHeight: 300,
    syncState: {
      next_page_token: 'history-cursor',
      complete: false,
      rate_limited_until: null,
      stats_json: {
        head_catchup: {
          direction: 'forward',
          next_page_token: '',
          floor_height: 250,
          watermark_height: 250,
          max_height: 250,
          complete: true
        }
      }
    }
  });

  const result = await ingestRujiraBaseFeeActionPages(client, {
    maxPages: 1,
    headMaxPages: 1,
    requestDelayMs: 0,
    fetchForwardPage: async () => ({
      actions: [midgardAction(300)],
      meta: { prevPageToken: '' }
    }),
    fetchPage: async () => {
      throw new Error('old page timed out');
    }
  });

  assert.equal(result.head_catchup.complete, true);
  assert.equal(result.head_catchup.watermark_height, 300);
  assert.equal(result.backfill.error, 'old page timed out');
  assert.equal(result.next_page_token, 'history-cursor');
  assert.equal(client.savedStates.at(-1).stats_json.head_catchup.watermark_height, 300);
});

test('dashboard provenance reflects persisted Dune and legacy rows instead of the last sync state alone', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { getRujiraBaseFeesDashboardPayload } = await import('../src/shared/rujira-base-fees.js');
  const client = {
    query: async (sql) => {
      if (sql.includes('from rujira_base_fee_actions')) {
        return { rows: [{ count: '2', min_height: '1', max_height: '2' }] };
      }
      if (sql.includes('from rujira_base_fee_blocks')) {
        return { rows: [{ status: 'fetched', count: '2' }] };
      }
      if (sql.includes('source_providers')) {
        return {
          rows: [{
            total_events: '2',
            included_events: '2',
            excluded_events: '0',
            active_heights: '2',
            included_fee_rune: '3',
            included_fee_usd: '4',
            source_providers: ['dune', 'legacy'],
            updated_at: '2026-05-01T00:00:00.000Z'
          }]
        };
      }
      if (sql.includes('from rujira_base_fee_sync_state')) {
        return {
          rows: [{
            next_page_token: '',
            complete: true,
            rate_limited_until: null,
            updated_at: '2026-05-01T00:00:00.000Z',
            stats_json: {
              source: 'dune',
              dune_query_id: '7620091',
              dune_execution_id: 'execution-1',
              head_catchup: {
                direction: 'forward',
                complete: false,
                floor_height: 100,
                watermark_height: 90,
                min_height: 150,
                max_height: 200,
                pages: 4,
                next_page_token: 'head-next',
                error: 'temporary timeout'
              }
            }
          }]
        };
      }
      if (sql.includes("job_name = 'rujira-base-fees-ws-listener'")) {
        return { rows: [] };
      }
      return { rows: [] };
    }
  };

  const payload = await getRujiraBaseFeesDashboardPayload(client);

  assert.equal(payload.meta.source, 'mixed-dune-and-legacy-postgres');
  assert.deepEqual(payload.meta.sourceProviders, ['dune', 'legacy']);
  assert.match(payload.meta.method, /Canonical swap identities prevent/i);
  assert.deepEqual(payload.meta.headCatchup, {
    direction: 'forward',
    complete: false,
    floorHeight: 100,
    watermarkHeight: 90,
    minHeight: 150,
    maxHeight: 200,
    pages: 4,
    nextPageToken: 'head-next',
    error: 'temporary timeout'
  });
});


for (const sample of [
  { height: 28558676, feeAtomic: 6608285, txId: '803B6D5277414548DA0CBF2C5C0DD9DD0BA2AA3317B79CD3B4A9CE9454C51D18', label: 'VS v2 swap' },
  { height: 28531109, feeAtomic: 1114027, txId: '9AA73213939DF6FDC27BADCA1B852E51D010764CFDCE8858D354E40885FBB31E', label: 'VS v2 arbitrage' }
]) {
  test(`parseRujiraBaseFeeBlock includes real ${sample.label} fees from the new deployment`, async () => {
    process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
    const { parseRujiraBaseFeeBlock } = await import('../src/shared/rujira-base-fees.js');
    const fixture = JSON.parse(readFileSync(new URL(`./fixtures/rujira-vs-v2-${sample.height}.json`, import.meta.url), 'utf8'));
    const parsed = parseRujiraBaseFeeBlock(sample.height, fixture);
    const rows = parsed.events.filter(row => row.swap_id === sample.txId);
    assert.equal(rows.length, 2, 'both executed pool legs must be tracked');
    assert.ok(rows.every(row => row.included), 'verified app-layer swaps contribute to generated fees');
    assert.equal(Math.round(rows.reduce((total, row) => total + row.liquidity_fee_rune, 0) * 1e8), sample.feeAtomic);
    assert.ok(rows.every(row => row.source_contract === 'thor18wkpr24rha007awldxx5hkyxdtnw5jamnuez9e27y6qy9u0tpkrqukal6t'), 'attribute fees to the FIN market, not an unrelated event');
  });
}

function realVsFixture(height) {
  return JSON.parse(readFileSync(new URL(`./fixtures/rujira-vs-v2-${height}.json`, import.meta.url), 'utf8'));
}

function setAttribute(row, key, value) {
  row.attributes.find(attribute => attribute.key === key).value = value;
}

function attribute(row, key) {
  return row.attributes.find(item => item.key === key)?.value;
}

test('v2 arb attribution rejects missing, cross-contract, conflicting and failed-transaction evidence', async t => {
  const { parseRujiraBaseFeeBlock } = await import('../src/shared/rujira-base-fees.js');
  const cases = {
    'missing native ID': rows => rows.filter(row => !attribute(row, 'native_tx_id')),
    'wrong native ID': rows => { setAttribute(rows.find(row => attribute(row, 'native_tx_id')), 'native_tx_id', 'A'.repeat(64)); return rows; },
    'unverified native ID emitter': rows => { setAttribute(rows.find(row => attribute(row, 'native_tx_id')), '_contract_address', RUJIRA_VS_CONTRACTS[1].address); return rows; },
    'wrong FIN market': rows => { setAttribute(rows.find(row => attribute(row, 'action') === 'arb_swap'), 'fin', 'thor1anothermarket'); return rows; },
    'wrong lot provider': rows => { setAttribute(rows.find(row => row.type === 'wasm-rujira-fin/arb_lot'), 'provider', RUJIRA_VS_CONTRACTS[1].address); return rows; },
    'offer does not match either executed leg': rows => { setAttribute(rows.find(row => row.type === 'wasm-rujira-fin/arb_lot'), 'offer', '1btc-btc'); return rows; },
    'duplicate native ID contexts': rows => [...rows.filter(row => row.type !== 'swap'), ...rows],
    'wrong final sender': rows => { rows.filter(row => row.type === 'swap').forEach(row => setAttribute(row, 'from', RUJIRA_VS_CONTRACTS[1].address)); return rows; },
    'failed transaction context': rows => rows
  };
  for (const [name, mutate] of Object.entries(cases)) await t.test(name, () => {
    const fixture = realVsFixture(28531109);
    fixture.result.finalize_block_events = mutate(fixture.result.finalize_block_events);
    if (name === 'failed transaction context') {
      const rows = fixture.result.finalize_block_events;
      fixture.result.txs_results = [{ code: 5, events: rows.filter(row => row.type !== 'swap') }];
      fixture.result.finalize_block_events = rows.filter(row => row.type === 'swap');
    }
    assert.equal(parseRujiraBaseFeeBlock(28531109, fixture).events.length, 0, name);
  });
});

test('v2 memo matching is contract-scoped and retains direct/RUJI Swap exclusions', async () => {
  const { parseRujiraBaseFeeBlock, RUJI_SWAP_REVENUE_COLLECTOR } = await import('../src/shared/rujira-base-fees.js');
  const fixture = realVsFixture(28558676);
  const swaps = fixture.result.finalize_block_events.filter(row => row.type === 'swap');
  const memo = fixture.result.txs_results.flatMap(tx => tx.events || []).find(row => row.type === 'wasm-rujira-thorchain-swap/swap');
  assert.ok(memo);
  const context = [{ code: 0, events: [memo] }];
  const direct = parseRujiraBaseFeeBlock(28558676, { result: { txs_results: context, finalize_block_events: swaps } });
  assert.equal(direct.events.length, 2);
  assert.ok(direct.events.every(row => !row.included && row.classification === 'direct_ruji_swap_excluded'));
  context[0].events.unshift(event('wasm-rujira-revenue/run', { _contract_address: RUJI_SWAP_REVENUE_COLLECTOR, denom: 'rune' }));
  const excluded = parseRujiraBaseFeeBlock(28558676, { result: { txs_results: context, finalize_block_events: swaps } });
  assert.ok(excluded.events.every(row => !row.included && row.classification === 'ruji_swap_revenue_excluded'));
  setAttribute(memo, '_contract_address', RUJIRA_VS_CONTRACTS[0].address);
  const mismatched = parseRujiraBaseFeeBlock(28558676, { result: { txs_results: context, finalize_block_events: swaps } });
  assert.equal(mismatched.events.length, 0, 'a matching memo from another deployment is insufficient');
});

test('all VS sources share a bounded scan allowance and v2 starts at deployment despite the old websocket tip', async () => {
  const { ingestRujiraBaseFeeSources } = await import('../src/shared/rujira-base-fees.js');
  const client = createActionIngestClient({ maxHeight: 99999999 });
  const requests = [];
  const result = await ingestRujiraBaseFeeSources(client, {
    headMaxPages: 6, maxPages: 0, requestDelayMs: 0,
    fetchForwardPage: async (request, contract) => {
      requests.push({ ...request, contract: contract.key });
      if (contract.key === 'vs-v1-swap') throw new Error('legacy archive timeout');
      const action = midgardAction(contract.deployedHeight + 1);
      action.in[0].address = contract.address;
      return { actions: [action], meta: { prevPageToken: `more-${contract.key}` } };
    }
  });
  assert.equal(requests.length, 5, 'at most six forward attempts across all deployments, including failures');
  assert.deepEqual(requests[0], { fromHeight: 28519564, contract: 'vs-v2-swap' });
  assert.deepEqual(requests[2], { fromHeight: 28519564, contract: 'vs-v2-arb' });
  assert.equal(result.sources[0].actions, 2);
  assert.equal(result.sources[1].actions, 2);
  assert.equal(result.sources[2].head_catchup.error, 'legacy archive timeout');
  assert.deepEqual(new Set(client.savedStates.map(row => row.sync_key)), new Set(RUJIRA_VS_CONTRACTS.map(row => row.syncKey)));
  assert.equal(client.savedStates.find(row => row.sync_key === RUJIRA_VS_CONTRACTS[1].syncKey).stats_json.head_catchup.next_page_token, 'more-vs-v2-swap');
});

const acquisitionDatabaseUrl = process.env.ACQUISITION_TEST_DATABASE_URL;
const integration = acquisitionDatabaseUrl ? test : test.skip;
integration('v2 discovery durably resumes, reparses cached blocks once, deduplicates live/replay rows and reports unfinished coverage', async t => {
  assert.match(decodeURIComponent(new URL(acquisitionDatabaseUrl).pathname.slice(1)), /^(?:boonetools_)?acquisition_test(?:_|$)/);
  const { default: pg } = await import('pg');
  const { ingestRujiraBaseFeeActionPages, saveParsedRujiraBaseFeeBlock, getRujiraBaseFeesDashboardPayload } = await import('../src/shared/rujira-base-fees.js');
  const db = new pg.Client({ connectionString: acquisitionDatabaseUrl });
  await db.connect();
  t.after(() => db.end());
  for (const name of ['actions', 'blocks', 'events', 'sync_state', 'job_runs']) {
    await db.query(`create temporary table rujira_base_fee_${name} (like public.rujira_base_fee_${name} including all)`);
  }
  const source = RUJIRA_VS_CONTRACTS[1];
  await db.query(`insert into rujira_base_fee_sync_state (sync_key, next_page_token, complete)
    values ($1, 'legacy-history', false)`, [RUJIRA_VS_CONTRACTS[0].syncKey]);
  await db.query(`insert into rujira_base_fee_blocks (height, status, scan_json)
    values (28558676, 'fetched', '{}'), (99999999, 'fetched', '{}')`);
  await db.query(`insert into rujira_base_fee_actions (action_key, height, raw_action)
    select 'historical-' || n, 100000 + n, jsonb_build_object('in', jsonb_build_array(jsonb_build_object('address', $1::text)))
    from generate_series(1, 2000) n`, [RUJIRA_VS_CONTRACTS[0].address]);
  const action = midgardAction(28558676, '803B6D5277414548DA0CBF2C5C0DD9DD0BA2AA3317B79CD3B4A9CE9454C51D18');
  action.in[0].address = source.address;
  const settings = { contractKey: source.key, headMaxPages: 1, maxPages: 0, requestDelayMs: 0 };
  await ingestRujiraBaseFeeActionPages(db, { ...settings, fetchForwardPage: async request => {
    assert.deepEqual(request, { fromHeight: source.deployedHeight });
    return { actions: [action], meta: { prevPageToken: 'saved-v2-page' } };
  } });
  assert.equal((await db.query('select status from rujira_base_fee_blocks where height = 28558676')).rows[0].status, 'pending');
  await ingestRujiraBaseFeeActionPages(db, { ...settings, fetchForwardPage: async request => {
    assert.deepEqual(request, { prevPageToken: 'saved-v2-page' });
    return { actions: [], meta: { prevPageToken: '' } };
  } });
  let coverageQuery;
  const reportingClient = { query: async (sql, values) => {
    if (sql.includes('candidate_blocks')) coverageQuery = { sql, values };
    return db.query(sql, values);
  } };
  const coverage = async () => (await getRujiraBaseFeesDashboardPayload(reportingClient)).meta.trackedContracts.find(row => row.key === source.key);
  let tracked = await coverage();
  assert.equal(tracked.backfillComplete, true, 'action indexing is complete');
  assert.equal(tracked.pendingBlockCount, 1);
  assert.equal(tracked.feesReady, false, 'candidate block has not been parsed');
  const sourceMetadata = (await getRujiraBaseFeesDashboardPayload(reportingClient)).meta.trackedContracts;
  assert.equal(sourceMetadata.find(row => row.key === 'vs-v1-swap').candidateBlockCount, 2000, 'historical legacy coverage is retained');
  await db.query('analyze rujira_base_fee_actions');
  const plan = (await db.query(`explain (analyze, format json) ${coverageQuery.sql}`, coverageQuery.values)).rows[0]['QUERY PLAN'][0].Plan;
  const descendants = node => [node, ...(node.Plans || []).flatMap(descendants)];
  const jsonScans = descendants(plan).filter(node => node['Function Name'] === 'jsonb_array_elements');
  assert.ok(jsonScans.length > 0);
  assert.ok(jsonScans.every(node => node['Actual Loops'] <= 1), 'only the one post-deployment action expands JSON; historical payloads are never expanded');
  const fixture = realVsFixture(28558676);
  await saveParsedRujiraBaseFeeBlock(db, 28558676, fixture, { blockTime: '2026-11-06T12:00:00Z', source: 'ws' });
  await saveParsedRujiraBaseFeeBlock(db, 28558676, fixture, { blockTime: '2026-11-06T12:00:00Z', source: 'backfill' });
  tracked = await coverage();
  assert.equal(tracked.pendingBlockCount, 0);
  assert.equal(tracked.includedEventCount, 2, 'live and address replay share canonical event identities');
  assert.equal(tracked.unpricedEventCount, 2);
  assert.equal(tracked.feesReady, false, 'completed action paging does not claim unpriced USD fees are ready');
  await db.query('update rujira_base_fee_events set rune_price_usd = 0.6, liquidity_fee_usd = liquidity_fee_rune * 0.6');
  assert.equal((await coverage()).feesReady, true);
  await ingestRujiraBaseFeeActionPages(db, { ...settings, fetchForwardPage: async request => {
    assert.deepEqual(request, { fromHeight: 28558677 });
    return { actions: [action], meta: { prevPageToken: '' } };
  } });
  assert.equal((await db.query('select status from rujira_base_fee_blocks where height = 28558676')).rows[0].status, 'fetched', 'same candidate is not requeued after the current parser has processed it');
  assert.equal((await db.query('select next_page_token from rujira_base_fee_sync_state where sync_key = $1', [RUJIRA_VS_CONTRACTS[0].syncKey])).rows[0].next_page_token, 'legacy-history');
  await db.query("update rujira_base_fee_blocks set status = 'error' where height = 28558676");
  tracked = await coverage();
  assert.equal(tracked.errorBlockCount, 1);
  assert.equal(tracked.feesReady, false);
});


integration('dashboard distinguishes unpriced positive fees from true zero across all aggregations', async t => {
  const { default: pg } = await import('pg');
  const { getRujiraBaseFeesDashboardPayload } = await import('../src/shared/rujira-base-fees.js');
  const db = new pg.Client({ connectionString: acquisitionDatabaseUrl });
  await db.connect();
  t.after(() => db.end());
  for (const name of ['actions', 'blocks', 'events', 'sync_state', 'job_runs']) {
    await db.query(`create temporary table rujira_base_fee_${name} (like public.rujira_base_fee_${name} including all)`);
  }
  const source = RUJIRA_VS_CONTRACTS[1];
  const entries = [
    ['priced-before', '2026-10-25T12:00:00Z', 2, 0.5, 'BTC.BTC'],
    ['priced-mixed', '2026-11-03T12:00:00Z', 4, 0.6, 'BTC.BTC'],
    ['unpriced', '2026-11-03T13:00:00Z', 3, 0, 'BTC.BTC'],
    ['zero-fee', '2026-11-04T12:00:00Z', 0, 0, 'ETH.ETH'],
    ['priced-after', '2026-11-10T12:00:00Z', 5, 0.7, 'ETH.ETH']
  ];
  for (const [key, time, fee, price, pool] of entries) {
    await db.query(`insert into rujira_base_fee_events
      (event_key, canonical_key, height, block_time, liquidity_fee_rune, rune_price_usd,
       liquidity_fee_usd, included, from_address, pool, classification)
      values ($1, $1, 28558676, $2, $3, $4, $3::double precision * $4::double precision, true, $5, $6, $6)`,
    [key, time, fee, price, source.address, pool]);
  }
  const payload = await getRujiraBaseFeesDashboardPayload(db);
  assert.equal(payload.meta.totalLiquidityFeeRune, 14);
  assert.equal(payload.meta.totalLiquidityFeeUsd, null, 'partial USD must not masquerade as the total');
  assert.equal(payload.meta.pricedLiquidityFeeUsd, 6.9);
  assert.equal(payload.meta.unpricedEventCount, 1);
  assert.equal(payload.meta.unpricedFeeRune, 3);
  assert.equal(payload.meta.pricingComplete, false);
  assert.equal(payload.meta.trackedContracts.find(row => row.key === source.key).unpricedEventCount, 1);
  for (const rows of [payload.daily, payload.weekly, payload.routes, payload.pools]) {
    const mixed = rows.find(row => row.unpriced_events === 1);
    assert.ok(mixed, 'each grouping discloses the missing positive-fee event');
    assert.equal(mixed.liquidity_fee_usd, null);
    assert.equal(mixed.pricing_complete, false);
    assert.equal(mixed.unpriced_fee_rune, 3);
    assert.ok(mixed.priced_fee_usd > 0, 'priced subtotal remains available');
  }
  assert.equal(payload.daily.find(row => row.day_start === '2026-11-03').priced_fee_usd, 2.4);
  assert.equal(payload.daily.find(row => row.day_start === '2026-11-04').liquidity_fee_usd, 0);
  assert.equal(payload.daily.find(row => row.day_start === '2026-11-04').pricing_complete, true);
  for (const rows of [payload.daily, payload.weekly]) {
    assert.equal(rows[0].cumulative_usd, 1);
    assert.equal(rows.at(-1).liquidity_fee_usd, 3.5);
    assert.equal(rows.at(-1).cumulative_usd, null, 'later priced buckets do not close an earlier gap');
    assert.equal(rows.at(-1).cumulative_priced_usd, 6.9);
    assert.equal(rows.at(-1).cumulative_unpriced_events, 1);
    assert.equal(rows.at(-1).cumulative_unpriced_fee_rune, 3);
    assert.equal(rows.at(-1).cumulative_pricing_complete, false);
  }
  const byKey = Object.fromEntries(payload.recent_events.map(row => [row.event_key, row]));
  assert.equal(byKey.unpriced.liquidity_fee_usd, null);
  assert.equal(byKey.unpriced.unpriced_events, 1);
  assert.equal(byKey.unpriced.priced_fee_usd, 0);
  assert.equal(byKey['zero-fee'].liquidity_fee_usd, 0);
  assert.equal(byKey['zero-fee'].unpriced_events, 0);
  assert.equal(byKey['zero-fee'].pricing_complete, true);
  assert.equal(byKey['priced-before'].liquidity_fee_usd, 1);

  // Normal price recovery fills only missing values; existing native and USD
  // amounts remain unchanged and cumulative completeness can recover naturally.
  await db.query("update rujira_base_fee_events set rune_price_usd = 0.6, liquidity_fee_usd = 1.8 where event_key = 'unpriced'");
  const recovered = await getRujiraBaseFeesDashboardPayload(db);
  assert.equal(recovered.meta.totalLiquidityFeeRune, 14);
  assert.equal(recovered.meta.totalLiquidityFeeUsd, 8.7);
  assert.equal(recovered.meta.unpricedEventCount, 0);
  assert.equal(recovered.meta.pricingComplete, true);
  assert.equal(recovered.daily.at(-1).cumulative_usd, 8.7);
  assert.equal(recovered.weekly.at(-1).cumulative_usd, 8.7);
});

test('recordRujiraBaseFeeWsBlock transactionally commits events + ws_verified_height and rolls back on error', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { recordRujiraBaseFeeWsBlock, RUJIRA_BASE_FEE_WS_SYNC_KEY } = await import(
    '../src/shared/rujira-base-fees.js'
  );

  const txLog = [];
  let wsParams = null;
  const okClient = {
    async query(sql, params = []) {
      const normalized = sql.trim().toLowerCase();
      if (normalized === 'begin' || normalized === 'commit' || normalized === 'rollback') {
        txLog.push(normalized);
        return { rows: [] };
      }
      if (sql.includes('insert into rujira_base_fee_sync_state')) {
        wsParams = params;
        return {
          rows: [{
            ws_verified_height: String(params[1]),
            stats_json: { generation: 2, contiguous_blocks: 10 }
          }]
        };
      }
      return { rows: [], rowCount: 1 };
    }
  };

  const emptyBlock = await recordRujiraBaseFeeWsBlock(okClient, {
    header: { height: 28600001, blockTime: '2026-10-20T12:00:00.000Z' },
    baseFees: { events: [], scan: {} },
    data: { block: { data: { txs: [] } }, result_finalize_block: { events: [], tx_results: [] } }
  });
  assert.deepEqual(txLog, ['begin', 'commit']);
  assert.equal(emptyBlock.complete, true);
  assert.equal(emptyBlock.wsVerifiedHeight, 28600001);
  assert.equal(wsParams[0], RUJIRA_BASE_FEE_WS_SYNC_KEY);
  assert.equal(wsParams[3], true);

  // Incomplete tx_results marks complete=false so ws_verified_height does not advance blindly.
  const incompleteBlock = await recordRujiraBaseFeeWsBlock(okClient, {
    header: { height: 28600002, blockTime: '2026-10-20T12:00:06.000Z' },
    baseFees: { events: [], scan: {} },
    data: { block: { data: { txs: ['tx1'] } }, result_finalize_block: { events: [], tx_results: [] } }
  });
  assert.equal(incompleteBlock.complete, false);
  assert.equal(wsParams[3], false);

  // Failure during persistence rolls back the transaction.
  const rollbackLog = [];
  const failingClient = {
    async query(sql) {
      const normalized = sql.trim().toLowerCase();
      if (normalized === 'begin' || normalized === 'commit' || normalized === 'rollback') {
        rollbackLog.push(normalized);
        return { rows: [] };
      }
      throw new Error('disk full');
    }
  };
  await assert.rejects(
    () => recordRujiraBaseFeeWsBlock(failingClient, {
      header: { height: 28600003, blockTime: '2026-10-20T12:00:12.000Z' },
      baseFees: { events: [], scan: {} },
      data: { block: { data: { txs: [] } }, result_finalize_block: { events: [], tx_results: [] } }
    }),
    /disk full/
  );
  assert.deepEqual(rollbackLog, ['begin', 'rollback']);
});

test('generated-fee action polling gates Midgard on contiguous WS coverage, advances fromHeight to max_height + 1, and dedupes /health', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    ingestRujiraBaseFeeActionPages,
    ingestRujiraBaseFeeSources
  } = await import('../src/shared/rujira-base-fees.js');

  const nowMs = Date.parse('2026-10-20T12:00:00Z');
  const healthyWsState = {
    ws_verified_height: 28600500,
    stats_json: {
      generation: 3,
      contiguous_blocks: 400,
      contiguous_since_height: 28600100,
      last_block_time: '2026-10-20T11:59:54Z'
    }
  };
  const completeSyncState = {
    next_page_token: '',
    complete: true,
    rate_limited_until: null,
    ws_verified_height: 28600200,
    updated_at: '2026-10-20T08:00:00Z',
    stats_json: {
      ws_generation: 3,
      last_midgard_reconciled_at: '2026-10-20T08:00:00Z',
      head_catchup: {
        direction: 'forward',
        next_page_token: '',
        floor_height: 28600000,
        watermark_height: 28600150,
        max_height: 28600150,
        complete: true
      }
    }
  };

  // Contiguous WS within 24h skips Midgard /actions and /health completely.
  let forwardCalls = 0;
  let healthCalls = 0;
  const skippedClient = createActionIngestClient({ syncState: completeSyncState, maxHeight: 28600500 });
  const skipped = await ingestRujiraBaseFeeActionPages(skippedClient, {
    contractKey: RUJIRA_VS_CONTRACTS[1].key,
    now: nowMs,
    wsState: healthyWsState,
    requestDelayMs: 0,
    fetchForwardPage: async () => { forwardCalls += 1; return { actions: [], meta: {} }; },
    fetchMidgardHealth: async () => { healthCalls += 1; return { database: true, inSync: true, lastAggregated: { height: 28600500 } }; }
  });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'ws_contiguous');
  assert.equal(skipped.ws_verified_height, 28600500);
  assert.equal(forwardCalls, 0);
  assert.equal(healthCalls, 0);

  // WS generation bump (reconnect/gap) triggers reconciliation and starts at max_height + 1 (28600151).
  const gapRequests = [];
  const gapClient = createActionIngestClient({ syncState: completeSyncState, maxHeight: 28600500 });
  const gapResult = await ingestRujiraBaseFeeActionPages(gapClient, {
    contractKey: RUJIRA_VS_CONTRACTS[1].key,
    now: nowMs,
    wsState: { ...healthyWsState, stats_json: { ...healthyWsState.stats_json, generation: 4 } },
    requestDelayMs: 0,
    fetchForwardPage: async (request) => {
      gapRequests.push(request);
      return { actions: [], meta: { prevPageToken: '' } };
    },
    fetchMidgardHealth: async () => {
      healthCalls += 1;
      return { database: true, inSync: true, lastAggregated: { height: 28600500 } };
    }
  });
  assert.equal(gapResult.skipped, undefined);
  assert.deepEqual(gapRequests, [{ fromHeight: 28600151 }]);
  assert.equal(healthCalls, 1);

  // Multi-contract reconciliation shares a single /health lookup across all 3 VS contracts.
  let sharedHealthCalls = 0;
  const multiClient = createActionIngestClient({
    syncState: {
      ...completeSyncState,
      stats_json: {
        ...completeSyncState.stats_json,
        last_midgard_reconciled_at: '2026-10-19T10:00:00Z'
      }
    },
    maxHeight: 28600500
  });
  await ingestRujiraBaseFeeSources(multiClient, {
    headMaxPages: 6,
    maxPages: 0,
    requestDelayMs: 0,
    now: nowMs,
    wsState: healthyWsState,
    fetchForwardPage: async () => ({ actions: [], meta: { prevPageToken: '' } }),
    fetchMidgardHealth: async () => {
      sharedHealthCalls += 1;
      return { database: true, inSync: true, lastAggregated: { height: 28600500 } };
    }
  });
  assert.equal(sharedHealthCalls, 1, 'all 3 VS contracts must share one /health lookup per run');
});

test('incomplete backfill contract skips 5m head_refresh when WS is contiguous and escalates backfill abort backoff', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { ingestRujiraBaseFeeActionPages } = await import('../src/shared/rujira-base-fees.js');

  const nowMs = Date.parse('2026-12-05T01:30:00Z');
  const reconciledAt = '2026-12-05T00:00:01.000Z';
  const healthyWsState = {
    ws_verified_height: 28957049,
    stats_json: {
      generation: 6,
      contiguous_blocks: 1300,
      contiguous_since_height: 28955462,
      last_block_time: '2026-12-05T01:29:54Z'
    }
  };
  const incompleteInCooldown = {
    next_page_token: '229594509000000016',
    complete: false,
    rate_limited_until: null,
    ws_verified_height: 28957000,
    updated_at: '2026-12-05T01:25:00Z',
    stats_json: {
      ws_generation: 6,
      last_midgard_reconciled_at: reconciledAt,
      head_catchup: {
        direction: 'forward',
        next_page_token: '',
        floor_height: 28956000,
        watermark_height: 28956049,
        max_height: 28956000,
        complete: true
      },
      backfill: {
        consecutive_errors: 1,
        retry_after: '2026-12-05T02:05:11.000Z',
        error: ''
      }
    }
  };

  // Case 1: backfill in retry cooldown + WS contiguous -> 0 Midgard calls (ws_gated) while preserving token & reconcile timestamp.
  let forwardCalls = 0;
  let healthCalls = 0;
  let backfillCalls = 0;
  const cooldownClient = createActionIngestClient({ syncState: incompleteInCooldown, maxHeight: 28957049 });
  const gated = await ingestRujiraBaseFeeActionPages(cooldownClient, {
    contractKey: RUJIRA_VS_CONTRACTS[0].key,
    now: nowMs,
    maxPages: 2,
    headMaxPages: 2,
    wsState: healthyWsState,
    requestDelayMs: 0,
    fetchForwardPage: async () => { forwardCalls += 1; return { actions: [], meta: {} }; },
    fetchPage: async () => { backfillCalls += 1; return { actions: [], meta: {} }; },
    fetchMidgardHealth: async () => { healthCalls += 1; return { database: true, inSync: true, lastAggregated: { height: 28957049 } }; }
  });
  assert.equal(gated.skipped, true);
  assert.equal(gated.mode, 'ws_gated');
  assert.equal(gated.reason, 'ws_contiguous');
  assert.equal(gated.complete, false);
  assert.equal(gated.next_page_token, '229594509000000016');
  assert.equal(forwardCalls, 0);
  assert.equal(healthCalls, 0);
  assert.equal(backfillCalls, 0);
  assert.equal(cooldownClient.savedStates.at(-1).next_page_token, '229594509000000016');
  assert.equal(cooldownClient.savedStates.at(-1).stats_json.last_midgard_reconciled_at, reconciledAt);

  // Case 2: backfill retry window elapsed while WS is still contiguous -> skip head_refresh, run ONLY backfill,
  // and escalate retry_after from 1h -> 2h on consecutive error (2nd consecutive error = 2h).
  const retryDueNow = Date.parse('2026-12-05T02:10:00Z');
  const backfillDueClient = createActionIngestClient({ syncState: incompleteInCooldown, maxHeight: 28957500 });
  const retried = await ingestRujiraBaseFeeActionPages(backfillDueClient, {
    contractKey: RUJIRA_VS_CONTRACTS[0].key,
    now: retryDueNow,
    maxPages: 2,
    headMaxPages: 2,
    wsState: {
      ...healthyWsState,
      ws_verified_height: 28957500,
      stats_json: { ...healthyWsState.stats_json, last_block_time: '2026-12-05T02:09:55Z' }
    },
    requestDelayMs: 0,
    fetchForwardPage: async () => { forwardCalls += 1; return { actions: [], meta: {} }; },
    fetchPage: async (token) => {
      backfillCalls += 1;
      assert.equal(token, '229594509000000016');
      throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    },
    fetchMidgardHealth: async () => { healthCalls += 1; return { database: true, inSync: true, lastAggregated: { height: 28957500 } }; }
  });
  assert.equal(forwardCalls, 0, 'head_refresh must stay skipped while WS is contiguous');
  assert.equal(healthCalls, 0, '/health must stay skipped when head_refresh is skipped');
  assert.equal(backfillCalls, 1, 'backfill should run when retry_after has elapsed');
  assert.equal(retried.backfill.consecutive_errors, 2);
  assert.equal(retried.backfill.retry_after, new Date(retryDueNow + 2 * 60 * 60 * 1000).toISOString());
  assert.equal(backfillDueClient.savedStates.at(-1).stats_json.last_midgard_reconciled_at, reconciledAt);
});

test('getRujiraBaseFeesDashboardPayload executes queries sequentially on one client without overlapping queries', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { getRujiraBaseFeesDashboardPayload } = await import('../src/shared/rujira-base-fees.js');

  let active = 0;
  let maxActive = 0;
  const client = {
    async query(sql) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      if (sql.includes('from rujira_base_fee_actions') && sql.includes('min(height)')) {
        return { rows: [{ count: 0, min_height: 0, max_height: 0 }] };
      }
      if (sql.includes('from rujira_base_fee_events') && sql.includes('total_events')) {
        return { rows: [{ total_events: 0, included_events: 0, excluded_events: 0, active_heights: 0, included_fee_rune: 0, included_fee_usd: 0, unpriced_events: 0, unpriced_fee_rune: 0, priced_fee_usd: 0, source_providers: [], source_coverage: [], updated_at: null }] };
      }
      return { rows: [] };
    }
  };

  const payload = await getRujiraBaseFeesDashboardPayload(client);
  assert.equal(maxActive, 1, 'single advisory-lock client must never receive concurrent client.query calls');
  assert.equal(payload.schema_version, 3);
  assert.equal(typeof payload.model_revision, 'string');
  assert.equal(payload.meta.latestHeight, 0);
});

test('getRujiraBaseFeesDashboardPayload exposes meta.latestHeight and advances model_revision when pricing completes at same height (H8)', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { getRujiraBaseFeesDashboardPayload } = await import('../src/shared/rujira-base-fees.js');

  function makeDashboardClient({ unpricedEvents, includedFeeUsd, pricedFeeUsd, updatedAt }) {
    return {
      async query(sql) {
        if (sql.includes('from rujira_base_fee_actions') && sql.includes('min(height)')) {
          return { rows: [{ count: 10, min_height: 28000000, max_height: 28965700 }] };
        }
        if (sql.includes('from rujira_base_fee_events') && sql.includes('total_events')) {
          return {
            rows: [{
              total_events: 12,
              included_events: 10,
              excluded_events: 2,
              active_heights: 8,
              min_height: 28000010,
              max_height: 28965700,
              included_fee_rune: 42.5,
              included_fee_usd: includedFeeUsd,
              unpriced_events: unpricedEvents,
              unpriced_fee_rune: unpricedEvents ? 2.5 : 0,
              priced_fee_usd: pricedFeeUsd,
              source_providers: ['liquify-ws'],
              source_coverage: [],
              updated_at: updatedAt
            }]
          };
        }
        return { rows: [] };
      }
    };
  }

  const unpricedPayload = await getRujiraBaseFeesDashboardPayload(
    makeDashboardClient({
      unpricedEvents: 1,
      includedFeeUsd: 70,
      pricedFeeUsd: 70,
      updatedAt: '2026-12-05T17:20:00.000Z'
    })
  );
  const pricedPayload = await getRujiraBaseFeesDashboardPayload(
    makeDashboardClient({
      unpricedEvents: 0,
      includedFeeUsd: 74.625,
      pricedFeeUsd: 74.625,
      updatedAt: '2026-12-05T17:25:00.000Z'
    })
  );

  assert.equal(unpricedPayload.meta.firstHeight, 28000010);
  assert.equal(unpricedPayload.meta.latestHeight, 28965700);
  assert.equal(pricedPayload.meta.latestHeight, 28965700);
  assert.equal(unpricedPayload.meta.totalLiquidityFeeUsd, null);
  assert.equal(pricedPayload.meta.totalLiquidityFeeUsd, 74.625);
  assert.ok(unpricedPayload.model_revision);
  assert.ok(pricedPayload.model_revision);
  assert.equal(unpricedPayload.meta.modelRevision, unpricedPayload.model_revision);
  assert.notEqual(
    unpricedPayload.model_revision,
    pricedPayload.model_revision,
    'model_revision must advance when weekly pricing finishes even at the same latestHeight'
  );
});

test('recordRujiraBaseFeeWsBlock emits post-commit spot preview + wake only after commit for included live WS events (H8)', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { recordRujiraBaseFeeWsBlock } = await import('../src/shared/rujira-base-fees.js');

  const includedEvent = {
    event_key: 'vs-swap-28965710-1',
    height: 28965710,
    block_time: '2026-12-05T17:22:00.000Z',
    swap_id: 'ABCDEF123456',
    pool: 'BTC.BTC',
    chain: 'BTC',
    from_address: 'thor1n5a08r0zvmqca39ka2tgwlkjy9ugalutk7fjpzptfppqcccnat2ska5t4g',
    to_address: 'thor1user',
    coin: '1000000 BTC.BTC',
    memo: '=:THOR.RUNE:thor1user',
    liquidity_fee_base: '125000000',
    liquidity_fee_rune: 1.25,
    rune_price_usd: 0,
    liquidity_fee_usd: 0,
    classification: 'rujira-fin',
    included: true,
    source_contract: 'thor1n5a08r0zvmqca39ka2tgwlkjy9ugalutk7fjpzptfppqcccnat2ska5t4g',
    source_label: 'RUJI Trade',
    source_denom: 'btc-btc',
    source: 'liquify-ws'
  };

  const log = [];
  const notifications = [];
  const client = {
    async query(sql, params = []) {
      const normalized = sql.trim().toLowerCase();
      if (normalized === 'begin' || normalized === 'commit' || normalized === 'rollback') {
        log.push(normalized);
        return { rows: [] };
      }
      if (normalized.startsWith('select pg_notify')) {
        log.push(`notify:${params[0]}`);
        notifications.push({ channel: params[0], payload: JSON.parse(params[1]), raw: params[1] });
        return { rows: [] };
      }
      if (normalized.includes('from api_read_models')) {
        log.push('read_thornode_core');
        return {
          rows: [{
            model_key: 'thornode-core:v1',
            schema_version: 4,
            etag: '"core-etag"',
            generated_at: '2026-12-05T17:21:55.000Z',
            source_updated_at: '2026-12-05T17:21:50.000Z',
            fresh_until: '2026-12-05T17:26:00.000Z',
            published_at: '2026-12-05T17:21:55.000Z',
            payload_json: {
              network: { rune_price_in_tor: '200000000' },
              field_meta: { network: { fetched_at: '2026-12-05T17:21:40.000Z' } }
            }
          }]
        };
      }
      if (normalized.includes('insert into rujira_base_fee_sync_state')) {
        return {
          rows: [{
            ws_verified_height: String(params[1]),
            stats_json: { generation: 1, contiguous_blocks: 3 }
          }]
        };
      }
      return { rows: [], rowCount: 1 };
    }
  };

  const result = await recordRujiraBaseFeeWsBlock(
    client,
    {
      header: { height: 28965710, blockTime: '2026-12-05T17:22:00.000Z' },
      baseFees: { events: [includedEvent], scan: {} },
      data: { block: { data: { txs: [] } }, result_finalize_block: { events: [], tx_results: [] } }
    },
    { source: 'liquify-ws', liveWakeEnabled: true }
  );

  assert.equal(result.includedEvents, 1);
  assert.equal(result.includedFeeRune, 1.25);
  assert.equal(includedEvent.rune_price_usd, 0);

  const commitIdx = log.indexOf('commit');
  const firstNotifyIdx = log.findIndex((entry) => entry.startsWith('notify:'));
  assert.ok(commitIdx >= 0 && firstNotifyIdx > commitIdx, 'notifications must run strictly post-commit');

  assert.equal(notifications.length, 2);
  assert.equal(notifications[0].channel, 'boonetools_model_revisions');
  assert.ok(Buffer.byteLength(notifications[0].raw, 'utf8') <= 1_200);
  assert.equal(notifications[0].payload.event, 'app_layer_preview');
  assert.equal(notifications[0].payload.kind, 'base_fee');
  assert.equal(notifications[0].payload.height, 28965710);
  assert.equal(notifications[0].payload.spot_rune_price_usd, 2);
  assert.equal(notifications[0].payload.spot_price_as_of, '2026-12-05T17:21:40.000Z');
  assert.equal(notifications[0].payload.summary.liquidity_fee_rune, 1.25);
  assert.deepEqual(notifications[0].payload.summary.pools, ['BTC.BTC']);

  assert.equal(notifications[1].channel, 'boonetools_work_wake');
  assert.equal(notifications[1].payload.kind, 'app_layer');
  assert.equal(notifications[1].payload.height, 28965710);
  assert.equal(notifications[1].payload.balanceDirty, true);

  // Excluded-only events or backfill sources must NOT emit previews.
  const quietNotifications = [];
  await recordRujiraBaseFeeWsBlock(
    {
      async query(sql, params = []) {
        if (sql.trim().toLowerCase().startsWith('select pg_notify')) {
          quietNotifications.push(params);
        }
        return { rows: [{ ws_verified_height: '28965711', stats_json: { generation: 1, contiguous_blocks: 4 } }], rowCount: 1 };
      }
    },
    {
      header: { height: 28965711, blockTime: '2026-12-05T17:22:06.000Z' },
      baseFees: { events: [{ ...includedEvent, included: false }], scan: {} },
      data: { block: { data: { txs: [] } }, result_finalize_block: { events: [], tx_results: [] } }
    },
    { source: 'liquify-ws', liveWakeEnabled: true }
  );
  assert.equal(quietNotifications.length, 0);
});
