import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildStuckTransactionSnapshot,
  classifyStuckTransactions,
  fetchSwapQueue
} from '../src/shared/stuck-transactions.js';
import { handleStuckTransactions } from '../src/handlers/stuck-transactions.js';

const TX_ID = 'CF8793762848DD0712843397786D8AAB635D94F74334DDC86E1730B071BC0A80';
const MAIN_COIN = {
  asset: 'TRON.USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T',
  amount: '111397538000'
};

function baseInput(overrides = {}) {
  return {
    outboundQueue: [{
      height: 9900,
      in_hash: TX_ID,
      chain: 'TRON',
      to_address: 'TLe4fXH3X6yBeM13xKuhkiZ1KhNYEsdDmN',
      coin: MAIN_COIN
    }],
    statuses: new Map([[TX_ID, {
      planned_out_txs: [{
        chain: 'TRON',
        to_address: 'TLe4fXH3X6yBeM13xKuhkiZ1KhNYEsdDmN',
        coin: MAIN_COIN,
        refund: false
      }],
      out_txs: [],
      stages: {
        inbound_finalised: { completed: true },
        outbound_signed: {
          scheduled_outbound_height: 9000,
          blocks_since_scheduled: 1000,
          completed: false
        }
      }
    }]]),
    mimir: { OBSERVATIONDELAYFLEXIBILITY: 20 },
    constants: {
      int_64_values: {
        SigningTransactionPeriod: 300,
        ObservationDelayFlexibility: 10,
        StreamingSwapPause: 0
      }
    },
    lastBlocks: [{ chain: 'THOR', thorchain: 10000 }],
    inboundAddresses: [{ chain: 'TRON', halted: false }],
    ...overrides
  };
}

test('classifies an overdue unpaid outbound using the original scheduled height', () => {
  const result = classifyStuckTransactions(baseInput());

  assert.equal(result.signingGraceBlocks, 320);
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].tx_id, TX_ID);
  assert.equal(result.transactions[0].overdue_blocks, 1000);
  assert.equal(result.transactions[0].amount, MAIN_COIN.amount);
});

test('keeps an unpaid obligation when sibling outbounds completed', () => {
  const input = baseInput();
  const status = input.statuses.get(TX_ID);
  status.planned_out_txs.unshift({
    chain: 'TRON',
    to_address: 'TLe4fXH3X6yBeM13xKuhkiZ1KhNYEsdDmN',
    coin: { ...MAIN_COIN, amount: '2500000' },
    refund: false
  });
  status.out_txs.push({
    chain: 'TRON',
    to_address: 'TLe4fXH3X6yBeM13xKuhkiZ1KhNYEsdDmN',
    coins: [{ ...MAIN_COIN, amount: '2500000' }]
  });

  const result = classifyStuckTransactions(input);
  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].completed_outbounds, 1);
  assert.equal(result.transactions[0].amount, MAIN_COIN.amount);
});

test('does not classify paid or within-window outbounds', () => {
  const paidInput = baseInput();
  paidInput.statuses.get(TX_ID).out_txs = [{
    chain: 'TRON',
    to_address: 'TLe4fXH3X6yBeM13xKuhkiZ1KhNYEsdDmN',
    coins: [MAIN_COIN]
  }];
  assert.equal(classifyStuckTransactions(paidInput).transactions.length, 0);

  const recentInput = baseInput();
  recentInput.statuses.get(TX_ID).stages.outbound_signed.scheduled_outbound_height = 9681;
  assert.equal(classifyStuckTransactions(recentInput).transactions.length, 0);

});

test('returns overdue signing-halted outbounds separately from actionable stuck transactions', () => {
  const result = classifyStuckTransactions(baseInput({
    mimir: { HALTSIGNINGTRON: 1 }
  }));

  assert.equal(result.transactions.length, 0);
  assert.equal(result.haltedTransactions.length, 1);
  assert.equal(result.haltedTransactions[0].tx_id, TX_ID);
  assert.equal(result.haltedTransactions[0].overdue_blocks, 1000);
  assert.equal(result.haltedTransactions[0].exclusion_reason, 'active_signing_halt');
});

test('snapshot keeps halted backlog outside its actionable transaction count', async () => {
  const input = baseInput({ mimir: { HALTSIGNINGTRON: 1 } });
  const fetcher = async (endpoint) => {
    if (endpoint === '/thorchain/queue/outbound') return input.outboundQueue;
    if (endpoint === '/thorchain/queue/scheduled') return [];
    if (endpoint.startsWith('/thorchain/queue/swap/paginated')) return { swap_queue: [] };
    if (endpoint === '/thorchain/swaps/streaming') return [];
    if (endpoint.startsWith('/thorchain/tx/status/')) return input.statuses.get(TX_ID);
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };

  const snapshot = await buildStuckTransactionSnapshot(fetcher, {
    coreSnapshot: {
      lastblock: input.lastBlocks,
      mimir: input.mimir,
      constants: input.constants,
      inbound_addresses: input.inboundAddresses,
      stale: false
    }
  });

  assert.equal(snapshot.count, 0);
  assert.deepEqual(snapshot.transactions, []);
  assert.equal(snapshot.halted_count, 1);
  assert.equal(snapshot.halted_transactions[0].tx_id, TX_ID);
});

test('classifies only streaming swaps that stopped beyond their progress window', () => {
  const input = baseInput({
    outboundQueue: [],
    statuses: new Map(),
    streamingSwaps: [
      {
        tx_id: 'STALLED',
        source_asset: 'ETH.ETH',
        target_asset: 'BCH.BCH',
        destination: 'bitcoincash:qtest',
        interval: 100,
        quantity: 10,
        count: 4,
        last_height: 9600,
        trade_target: '500000000'
      },
      {
        tx_id: 'PROGRESSING',
        source_asset: 'ETH.ETH',
        target_asset: 'BCH.BCH',
        interval: 100,
        quantity: 10,
        count: 4,
        last_height: 9800
      }
    ],
    inboundAddresses: [
      { chain: 'ETH', halted: false },
      { chain: 'BCH', halted: false }
    ]
  });

  const result = classifyStuckTransactions(input);
  assert.deepEqual(result.transactions.map((row) => row.tx_id), ['STALLED']);
  assert.equal(result.transactions[0].stage, 'streaming_swap');
});

test('excludes active limit orders and currently halted streaming swaps', () => {
  const streaming = {
    tx_id: 'LIMIT',
    source_asset: 'ETH.ETH',
    target_asset: 'BCH.BCH',
    interval: 100,
    quantity: 10,
    count: 1,
    last_height: 9000
  };
  const limitInput = baseInput({
    outboundQueue: [],
    statuses: new Map(),
    swapQueue: [{ tx: { id: 'LIMIT' }, swap_type: 'limit' }],
    streamingSwaps: [streaming]
  });
  assert.equal(classifyStuckTransactions(limitInput).transactions.length, 0);

  const pausedInput = baseInput({
    outboundQueue: [],
    statuses: new Map(),
    streamingSwaps: [{ ...streaming, tx_id: 'PAUSED' }],
    mimir: { STREAMINGSWAPPAUSE: 1 }
  });
  assert.equal(classifyStuckTransactions(pausedInput).transactions.length, 0);
});

test('stuck transaction scans reuse unchanged per-hash lookups across scheduler processes', async () => {
  const lookupRows = new Map();
  const client = {
    async query(sql, params = []) {
      if (sql.includes('select tx_id, queue_fingerprint')) {
        const lookupType = params[0];
        const hashes = params[1];
        return {
          rows: hashes.flatMap((hash) => {
            const row = lookupRows.get(`${lookupType}:${hash}`);
            return row ? [row] : [];
          })
        };
      }
      if (sql.includes('jsonb_to_recordset')) {
        for (const row of JSON.parse(params[0])) {
          lookupRows.set(`${row.lookup_type}:${row.tx_id}`, row);
        }
      }
      return { rows: [] };
    }
  };
  let statusCalls = 0;
  const fetcher = async (path) => {
    if (path === '/thorchain/queue/outbound') return baseInput().outboundQueue;
    if (path === '/thorchain/queue/scheduled') return [];
    if (path.startsWith('/thorchain/queue/swap/paginated')) return { swap_queue: [] };
    if (path === '/thorchain/swaps/streaming') return [];
    if (path.startsWith('/thorchain/tx/status/')) {
      statusCalls += 1;
      return baseInput().statuses.get(TX_ID);
    }
    throw new Error(`Unexpected endpoint ${path}`);
  };
  const coreSnapshot = {
    lastblock: baseInput().lastBlocks,
    mimir: baseInput().mimir,
    constants: baseInput().constants,
    inbound_addresses: baseInput().inboundAddresses,
    stale: false
  };

  const first = await buildStuckTransactionSnapshot(fetcher, { client, coreSnapshot });
  coreSnapshot.lastblock = [{ chain: 'THOR', thorchain: 10001 }];
  const second = await buildStuckTransactionSnapshot(fetcher, { client, coreSnapshot });
  assert.equal(first.lookups.fetched, 1);
  assert.equal(second.lookups.fetched, 0);
  assert.equal(second.lookups.reused, 1);
  assert.equal(statusCalls, 1);
  assert.equal(second.transactions.length, 1);
  assert.equal(second.transactions[0].overdue_blocks, 1001);
});


test('a rescheduled outbound reuses its status lookup until the obligation itself changes', async () => {
  const lookupRows = new Map();
  const client = {
    async query(sql, params = []) {
      if (sql.includes('select tx_id, queue_fingerprint')) {
        return { rows: params[1].flatMap((hash) => lookupRows.get(`${params[0]}:${hash}`) || []) };
      }
      if (sql.includes('jsonb_to_recordset')) {
        for (const row of JSON.parse(params[0])) lookupRows.set(`${row.lookup_type}:${row.tx_id}`, row);
      }
      return { rows: [] };
    }
  };
  let outboundQueue = baseInput().outboundQueue;
  let statusCalls = 0;
  const fetcher = async (path) => {
    if (path === '/thorchain/queue/outbound') return outboundQueue;
    if (path === '/thorchain/queue/scheduled') return [];
    if (path.startsWith('/thorchain/queue/swap/paginated')) return { swap_queue: [] };
    if (path === '/thorchain/swaps/streaming') return [];
    if (path.startsWith('/thorchain/tx/status/')) {
      statusCalls += 1;
      return baseInput().statuses.get(TX_ID);
    }
    throw new Error(`Unexpected endpoint ${path}`);
  };
  const coreSnapshot = {
    lastblock: baseInput().lastBlocks,
    mimir: baseInput().mimir,
    constants: baseInput().constants,
    inbound_addresses: baseInput().inboundAddresses,
    stale: false
  };
  const scan = () => buildStuckTransactionSnapshot(fetcher, { client, coreSnapshot });

  await scan();
  // THORNode reassigns an overdue outbound to another vault at a later height
  // with fresh gas; the transaction's own status has not moved.
  outboundQueue = [{ ...outboundQueue[0], height: 9960, vault_pub_key: 'thorpub1next',
    vault_pub_key_eddsa: 'thorpub1nexteddsa', gas_rate: '31', max_gas: [{ asset: 'TRON.TRX', amount: '42' }] }];
  const rescheduled = await scan();
  assert.equal(statusCalls, 1);
  assert.equal(rescheduled.lookups.reused, 1);
  assert.equal(rescheduled.transactions[0].retry_height, 9960);

  outboundQueue = [{ ...outboundQueue[0], coin: { ...MAIN_COIN, amount: '111397537000' } }];
  await scan();
  assert.equal(statusCalls, 2);
});

test('swap queue scanning uses bounded pages and includes transactions after the first page', async () => {
  const input = baseInput();
  const offsets = [];
  const inspected = [];
  const fetcher = async (endpoint) => {
    if (endpoint.startsWith('/thorchain/queue/swap/paginated')) {
      const url = new URL(endpoint, 'https://example.test');
      const limit = Number(url.searchParams.get('limit'));
      const offset = Number(url.searchParams.get('offset'));
      assert.ok(limit <= 100, 'queue pages must stay below the observed gRPC payload limit');
      offsets.push(offset);
      if (offset === 0) return { swap_queue: Array.from({ length: limit }, (_, i) => ({ tx: { id: `LIMIT-${i}` }, swap_type: 'limit' })), pagination: { offset, limit, total: limit + 1, has_next: true } };
      return { swap_queue: [{ tx: { id: TX_ID }, swap_type: 'market' }], pagination: { offset, limit, total: offset + 1, has_next: false } };
    }
    if (endpoint === '/thorchain/queue/outbound' || endpoint === '/thorchain/queue/scheduled' || endpoint === '/thorchain/swaps/streaming') return [];
    if (endpoint.startsWith('/thorchain/tx/status/')) { inspected.push(endpoint); return input.statuses.get(TX_ID); }
    if (endpoint.startsWith('/thorchain/tx/details/')) return {};
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };
  await buildStuckTransactionSnapshot(fetcher, { coreSnapshot: { lastblock: input.lastBlocks, mimir: input.mimir, constants: input.constants, inbound_addresses: input.inboundAddresses, stale: false } });
  assert.ok(offsets.length >= 2);
  assert.ok(inspected.some(endpoint => endpoint.endsWith(TX_ID)), 'later-page market swap must be inspected');
});

function swapQueuePage(endpoint, rows, total) {
  const url = new URL(endpoint, 'https://example.test');
  const offset = Number(url.searchParams.get('offset'));
  const limit = Number(url.searchParams.get('limit'));
  return { swap_queue: rows, pagination: { offset, limit, total, has_next: offset + rows.length < total } };
}

test('swap queue retries oversized pages at the same offset with a smaller limit', async () => {
  const calls = [];
  const oversized = Object.assign(new Error('Request failed (429)'), {
    status: 429,
    body: '{"code":8,"message":"grpc: received message larger than max (18456216 vs. 10485760)"}'
  });
  const rows = Array.from({ length: 75 }, (_, i) => ({ tx: { id: `SWAP-${i}` } }));
  const result = await fetchSwapQueue(async (endpoint, options) => {
    const url = new URL(endpoint, 'https://example.test');
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    calls.push([offset, limit]);
    assert.equal(options.shouldStop(oversized), true);
    if (limit > 50) throw oversized;
    return swapQueuePage(endpoint, rows.slice(offset, offset + limit), rows.length);
  });
  assert.deepEqual(calls, [[0, 100], [0, 50], [50, 50]]);
  assert.deepEqual(result, rows);
});

test('swap queue deduplicates entries repeated across pages', async () => {
  const first = Array.from({ length: 100 }, (_, i) => ({ tx: { id: `SWAP-${i}` } }));
  const result = await fetchSwapQueue(async (endpoint) => {
    const offset = Number(new URL(endpoint, 'https://example.test').searchParams.get('offset'));
    return swapQueuePage(endpoint, offset === 0 ? first : [first[99], { tx: { id: 'LAST' } }], 102);
  });
  assert.equal(result.length, 101);
  assert.equal(result.at(-1).tx.id, 'LAST');
});

test('swap queue fails the whole scan when a later page fails', async () => {
  const failure = new Error('second page unavailable');
  await assert.rejects(fetchSwapQueue(async (endpoint) => {
    const offset = Number(new URL(endpoint, 'https://example.test').searchParams.get('offset'));
    if (offset > 0) throw failure;
    return swapQueuePage(endpoint, Array.from({ length: 100 }, (_, i) => ({ tx: { id: `SWAP-${i}` } })), 101);
  }), failure);
});

test('swap queue respects genuine throttling instead of shrinking and retrying', async () => {
  for (const error of [
    Object.assign(new Error('Too many requests'), { status: 429 }),
    Object.assign(new Error('grpc: received message larger than max'), { status: 429, retryAfterSeconds: 60 })
  ]) {
    let calls = 0;
    await assert.rejects(fetchSwapQueue(async (endpoint, options) => {
      calls += 1;
      assert.equal(options.shouldStop(error), false);
      throw error;
    }), error);
    assert.equal(calls, 1);
  }
});

test('swap queue stops shrinking when one entry still exceeds the payload limit', async () => {
  const error = Object.assign(new Error('Payload too large'), { status: 413 });
  const limits = [];
  await assert.rejects(fetchSwapQueue(async (endpoint) => {
    limits.push(Number(new URL(endpoint, 'https://example.test').searchParams.get('limit')));
    throw error;
  }), error);
  assert.deepEqual(limits, [100, 50, 25, 12, 6, 3, 1]);
});

test('swap queue rejects invalid or truncated pagination', async () => {
  for (const payload of [
    {},
    { swap_queue: [{ tx: { id: 'FIRST' } }] },
    { swap_queue: [], pagination: { offset: 0, limit: 100, total: 10, has_next: true } },
    { swap_queue: [{ tx: { id: 'FIRST' } }], pagination: { offset: 0, limit: 100, total: 101, has_next: false } },
    { swap_queue: [], pagination: { offset: 100, limit: 100, total: 0, has_next: false } }
  ]) {
    await assert.rejects(fetchSwapQueue(async () => payload), /Invalid swap queue/);
  }
});

test('swap queue rejects a provider that repeats a page without making progress', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ tx: { id: `SWAP-${i}` } }));
  await assert.rejects(fetchSwapQueue(async (endpoint) => swapQueuePage(endpoint, rows, 1000)), /made no progress/);
});

test('swap queue bounds scanning and fails rather than publishing a truncated queue', async () => {
  let calls = 0;
  await assert.rejects(fetchSwapQueue(async (endpoint) => {
    calls += 1;
    const offset = Number(new URL(endpoint, 'https://example.test').searchParams.get('offset'));
    return swapQueuePage(endpoint, Array.from({ length: 100 }, (_, i) => ({ tx: { id: `SWAP-${offset + i}` } })), 1_000_000);
  }), /exceeded 200 pages/);
  assert.equal(calls, 200);
});

test('handleStuckTransactions serves the status-dashboard read model with zero live fetches', async () => {
  const warming = await handleStuckTransactions({}, new URL('http://127.0.0.1/stuck-transactions'), {
    getReadModel: async () => null
  });
  assert.equal(warming.status, 503);
  assert.equal(warming.headers['Retry-After'], '30');

  const ok = await handleStuckTransactions({}, new URL('http://127.0.0.1/stuck-transactions'), {
    getReadModel: async () => ({
      stale: false,
      payload: {
        as_of: '2026-10-20T12:00:00.000Z',
        network: { height: 25_000_000 },
        sources: { stuck: { as_of: '2026-10-20T11:59:30.000Z' } },
        stuck_transactions: {
          count: 1,
          transactions: [{ tx_id: TX_ID, chain: 'TRON' }],
          truncated: false,
          halted_count: 0,
          halted_transactions: [],
          halted_truncated: false,
          partial: false,
          failed_lookups: 0,
          scanned_height: 25_000_000
        }
      }
    })
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.count, 1);
  assert.equal(ok.body.height, 25_000_000);
  assert.equal(ok.body.scanned_at, '2026-10-20T11:59:30.000Z');
  assert.equal(ok.body.stale, false);
});

function createLookupCacheClient(nowFn = () => Date.now()) {
  const rows = new Map();
  return {
    rows,
    async query(sql, params = []) {
      const text = String(sql);
      if (text.includes('select tx_id, queue_fingerprint')) {
        const lookupType = params[0];
        const hashes = params[1];
        return {
          rows: hashes.flatMap((hash) => {
            const row = rows.get(`${lookupType}:${hash}`);
            return row ? [row] : [];
          })
        };
      }
      if (text.includes("where lookup_type = 'swap_queue'")) {
        const row = rows.get(`swap_queue:${params[0]}`);
        return { rows: row ? [row] : [] };
      }
      if (text.includes("where lookup_type in ('seen', 'status')")) {
        const hashes = params[0];
        const out = [];
        for (const hash of hashes) {
          for (const type of ['seen', 'status']) {
            const row = rows.get(`${type}:${hash}`);
            if (row) out.push(row);
          }
        }
        return { rows: out };
      }
      if (text.includes('jsonb_to_recordset')) {
        const stamp = new Date(nowFn());
        for (const row of JSON.parse(params[0])) {
          rows.set(`${row.lookup_type}:${row.tx_id}`, {
            ...row,
            fetched_at: stamp,
            updated_at: stamp
          });
        }
      }
      return { rows: [] };
    }
  };
}

test('skips zero-hash, already-signed, and within-window scheduled outbounds while inspecting overdue scheduled outbounds', async () => {
  const ZERO_HASH = '0'.repeat(64);
  const SIGNED_TX = 'A'.repeat(64);
  const FUTURE_SCHEDULED_TX = 'B'.repeat(64);
  const OVERDUE_SCHEDULED_TX = 'C'.repeat(64);
  const input = baseInput();
  const statusCalls = [];
  const fetcher = async (endpoint) => {
    if (endpoint === '/thorchain/queue/outbound') {
      return [
        { height: 9500, in_hash: ZERO_HASH, chain: 'BTC', to_address: 'bc1qmigrate', coin: MAIN_COIN, memo: 'MIGRATE:9500' },
        { height: 9500, in_hash: SIGNED_TX, out_hash: 'F'.repeat(64), chain: 'TRON', to_address: 'TLe4', coin: MAIN_COIN }
      ];
    }
    if (endpoint === '/thorchain/queue/scheduled') {
      return [
        { height: 10050, in_hash: FUTURE_SCHEDULED_TX, chain: 'TRON', to_address: 'TLe4', coin: MAIN_COIN },
        { height: 9600, in_hash: OVERDUE_SCHEDULED_TX, chain: 'TRON', to_address: 'TLe4fXH3X6yBeM13xKuhkiZ1KhNYEsdDmN', coin: MAIN_COIN }
      ];
    }
    if (endpoint.startsWith('/thorchain/queue/swap/paginated')) return { swap_queue: [] };
    if (endpoint === '/thorchain/swaps/streaming') return [];
    if (endpoint.startsWith('/thorchain/tx/status/')) {
      const hash = endpoint.split('/').pop();
      statusCalls.push(hash);
      return input.statuses.get(TX_ID);
    }
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };

  const snapshot = await buildStuckTransactionSnapshot(fetcher, {
    coreSnapshot: {
      lastblock: input.lastBlocks,
      mimir: input.mimir,
      constants: input.constants,
      inbound_addresses: input.inboundAddresses,
      stale: false
    }
  });

  assert.deepEqual(statusCalls, [OVERDUE_SCHEDULED_TX]);
  assert.equal(snapshot.count, 1);
  assert.equal(snapshot.transactions[0].tx_id, OVERDUE_SCHEDULED_TX);
});

test('defers fresh transient outbounds across scans, respects signing halts, and keeps cached overdue outbounds on fresh reschedule', async () => {
  let nowMs = Date.parse('2026-12-13T12:00:00.000Z');
  const client = createLookupCacheClient(() => nowMs);
  const input = baseInput();
  const HALTED_TX = 'D'.repeat(64);
  const ACTIVE_TX = 'E'.repeat(64);
  let currentHeight = 10000;
  let outboundQueue = [
    { height: 9998, in_hash: ACTIVE_TX, chain: 'BTC', to_address: 'bc1qactive', coin: MAIN_COIN },
    { height: 9998, in_hash: HALTED_TX, chain: 'TRON', to_address: 'TLe4fXH3X6yBeM13xKuhkiZ1KhNYEsdDmN', coin: MAIN_COIN }
  ];
  const statusCalls = [];
  const fetcher = async (endpoint) => {
    if (endpoint === '/thorchain/queue/outbound') return outboundQueue;
    if (endpoint === '/thorchain/queue/scheduled') return [];
    if (endpoint.startsWith('/thorchain/queue/swap/paginated')) return { swap_queue: [] };
    if (endpoint === '/thorchain/swaps/streaming') return [];
    if (endpoint.startsWith('/thorchain/tx/status/')) {
      const hash = endpoint.split('/').pop();
      statusCalls.push(hash);
      return {
        planned_out_txs: [{
          chain: hash === ACTIVE_TX ? 'BTC' : 'TRON',
          to_address: hash === ACTIVE_TX ? 'bc1qactive' : 'TLe4fXH3X6yBeM13xKuhkiZ1KhNYEsdDmN',
          coin: MAIN_COIN,
          refund: false
        }],
        out_txs: [],
        stages: {
          inbound_finalised: { completed: true },
          outbound_signed: {
            scheduled_outbound_height: 9998,
            blocks_since_scheduled: Math.max(0, currentHeight - 9998),
            completed: false
          }
        }
      };
    }
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };
  const scan = () => buildStuckTransactionSnapshot(fetcher, {
    client,
    now: () => nowMs,
    coreSnapshot: {
      lastblock: [{ chain: 'THOR', thorchain: currentHeight }],
      mimir: { OBSERVATIONDELAYFLEXIBILITY: 20, HALTSIGNINGTRON: 1 },
      constants: input.constants,
      inbound_addresses: [{ chain: 'BTC', halted: false }, { chain: 'TRON', halted: false }],
      stale: false
    }
  });

  // Scan 1: both fresh sightings are deferred (0 /tx/status calls).
  await scan();
  assert.deepEqual(statusCalls, []);

  // Scan 2 (+10 blocks): active chain tx is inspected once; halted chain tx stays deferred past 15 blocks.
  currentHeight = 10025;
  nowMs += 60_000;
  await scan();
  assert.deepEqual(statusCalls, [ACTIVE_TX]);

  // Scan 3 (+325 blocks, past signingGraceBlocks = 320): halted tx crosses overdue window and is inspected once.
  // Also reschedule ACTIVE_TX to a fresh height (10324) to confirm cached status prevents flicker & refetches.
  currentHeight = 10325;
  nowMs += 60_000;
  outboundQueue = [
    { ...outboundQueue[0], height: 10324 },
    outboundQueue[1]
  ];
  const third = await scan();
  assert.deepEqual(statusCalls, [ACTIVE_TX, HALTED_TX]);
  assert.equal(third.count, 1);
  assert.equal(third.transactions[0].tx_id, ACTIVE_TX);
  assert.equal(third.halted_count, 1);
  assert.equal(third.halted_transactions[0].tx_id, HALTED_TX);
});

test('caches paginated swap queue summary within TTL and refreshes after expiry', async () => {
  let nowMs = Date.parse('2026-12-13T12:00:00.000Z');
  const client = createLookupCacheClient(() => nowMs);
  const input = baseInput({ outboundQueue: [] });
  let swapQueueCalls = 0;
  const fetcher = async (endpoint) => {
    if (endpoint === '/thorchain/queue/outbound' || endpoint === '/thorchain/queue/scheduled') return [];
    if (endpoint === '/thorchain/swaps/streaming') {
      return [{
        tx_id: 'LIMIT-1',
        source_asset: 'ETH.ETH',
        target_asset: 'BCH.BCH',
        interval: 100,
        quantity: 10,
        count: 1,
        last_height: 9000
      }];
    }
    if (endpoint.startsWith('/thorchain/queue/swap/paginated')) {
      swapQueueCalls += 1;
      return {
        swap_queue: [{ tx: { id: 'LIMIT-1' }, swap_type: 'limit' }],
        pagination: { offset: 0, limit: 100, total: 1, has_next: false }
      };
    }
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };
  const scan = () => buildStuckTransactionSnapshot(fetcher, {
    client,
    now: () => nowMs,
    swapQueueCacheTtlMs: 300_000,
    coreSnapshot: {
      lastblock: input.lastBlocks,
      mimir: input.mimir,
      constants: input.constants,
      inbound_addresses: input.inboundAddresses,
      stale: false
    }
  });

  const first = await scan();
  assert.equal(swapQueueCalls, 1);
  assert.equal(first.count, 0);

  // Within 5-minute TTL: reuses cached limitSwapIds without touching /queue/swap/paginated.
  nowMs += 120_000;
  const second = await scan();
  assert.equal(swapQueueCalls, 1);
  assert.equal(second.count, 0);

  // Past TTL: refreshes from /queue/swap/paginated.
  nowMs += 200_000;
  await scan();
  assert.equal(swapQueueCalls, 2);
});

test('reuses fresh status-in-flight queues and falls back when stale or partially degraded', async () => {
  const nowMs = Date.parse('2026-12-13T12:00:20.000Z');
  const input = baseInput();
  const called = [];
  const fetcher = async (endpoint) => {
    called.push(endpoint);
    if (endpoint === '/thorchain/queue/outbound') return input.outboundQueue;
    if (endpoint === '/thorchain/queue/scheduled') return [];
    if (endpoint.startsWith('/thorchain/queue/swap/paginated')) return { swap_queue: [] };
    if (endpoint === '/thorchain/swaps/streaming') return [];
    if (endpoint.startsWith('/thorchain/tx/status/')) return input.statuses.get(TX_ID);
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };
  const coreSnapshot = {
    lastblock: input.lastBlocks,
    mimir: input.mimir,
    constants: input.constants,
    inbound_addresses: input.inboundAddresses,
    stale: false
  };

  const reused = await buildStuckTransactionSnapshot(fetcher, {
    now: () => nowMs,
    coreSnapshot,
    getStatusInFlight: async () => ({
      payload: {
        as_of: '2026-12-13T12:00:10.000Z',
        warnings: [],
        raw: {
          outboundQueue: input.outboundQueue,
          scheduledOutbounds: [],
          streamingSwaps: []
        }
      }
    })
  });
  assert.equal(reused.count, 1);
  assert.equal(called.includes('/thorchain/queue/outbound'), false);
  assert.equal(called.includes('/thorchain/queue/scheduled'), false);
  assert.equal(called.includes('/thorchain/swaps/streaming'), false);

  // Partial failure in status-in-flight (scheduledOutbounds null + warning) falls back to live fetches.
  called.length = 0;
  await buildStuckTransactionSnapshot(fetcher, {
    now: () => nowMs,
    coreSnapshot,
    getStatusInFlight: async () => ({
      payload: {
        as_of: '2026-12-13T12:00:10.000Z',
        warnings: ['scheduledOutbounds: unavailable'],
        raw: {
          outboundQueue: input.outboundQueue,
          scheduledOutbounds: null,
          streamingSwaps: []
        }
      }
    })
  });
  assert.equal(called.includes('/thorchain/queue/outbound'), true);
  assert.equal(called.includes('/thorchain/queue/scheduled'), true);
  assert.equal(called.includes('/thorchain/swaps/streaming'), true);
});

test('bounds per-run tx/status lookups and short-circuits immediately on 429 rate limits', async () => {
  const input = baseInput();
  const manyOutbounds = Array.from({ length: 12 }, (_, idx) => ({
    chain: 'ETH',
    in_hash: `TX_${String(idx + 1).padStart(2, '0')}`,
    to_address: '0xabc',
    coin: { asset: 'ETH.ETH', amount: '100000000' },
    memo: `OUT:TX_${String(idx + 1).padStart(2, '0')}`,
    height: input.height - 200
  }));
  const coreSnapshot = {
    payload: {
      stale: false,
      mimir: input.mimir,
      constants: input.constants,
      lastblock: input.lastBlocks,
      inbound_addresses: input.inboundAddresses
    }
  };
  const statusCalls = [];
  const capRes = await buildStuckTransactionSnapshot(async (path) => {
    if (path === '/thorchain/queue/outbound') return manyOutbounds;
    if (path === '/thorchain/queue/scheduled') return [];
    if (path === '/thorchain/swaps/streaming') return [];
    if (path.startsWith('/thorchain/queue/swap/paginated')) return { swap_queue: [] };
    if (path.startsWith('/thorchain/tx/status/')) {
      statusCalls.push(path);
      return { stages: { outbound_signed: { completed: false } } };
    }
    throw new Error(`unexpected ${path}`);
  }, { coreSnapshot, maxLookupsPerRun: 4 });
  assert.equal(statusCalls.length, 4, 'must cap per-run status lookups to avoid Cloudflare bursts');
  assert.equal(capRes.partial, true, 'deferred hashes keep snapshot explicitly partial until cached');
  assert.equal(capRes.failed_lookups, 8, 'remaining 8 hashes are deferred to the next scan cycle');

  const rateLimitedCalls = [];
  const rateLimitedRes = await buildStuckTransactionSnapshot(async (path) => {
    if (path === '/thorchain/queue/outbound') return manyOutbounds;
    if (path === '/thorchain/queue/scheduled') return [];
    if (path === '/thorchain/swaps/streaming') return [];
    if (path.startsWith('/thorchain/queue/swap/paginated')) return { swap_queue: [] };
    if (path.startsWith('/thorchain/tx/status/')) {
      rateLimitedCalls.push(path);
      throw Object.assign(new Error('Request failed (429) for /thorchain/tx/status'), { status: 429 });
    }
    throw new Error(`unexpected ${path}`);
  }, { coreSnapshot, maxLookupsPerRun: 8 });
  assert.ok(rateLimitedCalls.length <= 2, `must short-circuit on 429, made ${rateLimitedCalls.length} calls`);
  assert.equal(rateLimitedRes.partial, true, 'rate-limited scan marks snapshot partial');
});
