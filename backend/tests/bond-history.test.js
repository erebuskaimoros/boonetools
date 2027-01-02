import test from 'node:test';
import assert from 'node:assert/strict';

import {
  calculateBondHistoryRow,
  hasBondHistoryValue,
  isBondHistoryRowFreshForNodes,
  isPoisonedBondHistoryRow,
  isTransientHistoricalFetchError,
  matchesBondNodeSet,
  normalizeBondNodeAddresses
} from '../src/shared/bond-history.js';

process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:1/test';
const {
  BOND_SLASH_MIN_TOR,
  backfillBondSlashes,
  computeChurnBondSlash,
  extractNodeBondActionDeltas,
  extractProviderNodeSnapshot
} = await import('../src/shared/bond-slashes.js');
const {
  BOND_TX_EVENT_SYNC_TTL_MS,
  MAX_CHURNS_PER_PASS,
  currentChurns,
  handleBondHistory,
  isFreshBondTxSync
} = await import('../src/handlers/bond-history.js');

test('calculateBondHistoryRow includes earned rewards and operator fee adjustment', () => {
  const row = calculateBondHistoryRow({
    bondAddress: 'thor1bond',
    nodePayloads: [
      {
        current_award: '100000000',
        bond_providers: {
          node_operator_fee: '1000',
          providers: [
            { bond_address: 'thor1bond', bond: '400000000' },
            { bond_address: 'thor1other', bond: '600000000' }
          ]
        }
      }
    ],
    networkData: {
      rune_price_in_tor: '41152196'
    },
    churnHeight: 25573978,
    churnTimestamp: 1774980252
  });

  assert.deepEqual(row, {
    churn_height: 25573978,
    churn_timestamp: 1774980252,
    rune_stack: 436000000,
    user_bond: 400000000,
    rune_price: 0.41152196,
    rates_json: null
  });
  assert.equal(hasBondHistoryValue(row), true);
});

test('isPoisonedBondHistoryRow flags all-zero cached rows', () => {
  assert.equal(isPoisonedBondHistoryRow({
    rune_stack: 0,
    user_bond: 0,
    rune_price: 0
  }), true);

  assert.equal(isPoisonedBondHistoryRow({
    rune_stack: 0,
    user_bond: 0,
    rune_price: 0.4
  }), true);

  assert.equal(isPoisonedBondHistoryRow({
    rune_stack: 100,
    user_bond: 90,
    rune_price: 0.4
  }), false);
});

test('isTransientHistoricalFetchError treats rate limits and transport failures as retryable', () => {
  assert.equal(isTransientHistoricalFetchError(new Error('Request failed (429) for /thorchain/network')), true);
  assert.equal(isTransientHistoricalFetchError(new Error('Challenge response for /thorchain/network')), true);
  assert.equal(isTransientHistoricalFetchError(new Error('fetch failed')), true);
  assert.equal(isTransientHistoricalFetchError(new Error('Request failed (404) for /thorchain/node')), false);
});

const BOND_ADDR = 'thor1flrs4nkhjhg0yz4hsqmwfn7tm9zuj8qa2z2jcq';
const NODE_PRIMARY = 'thor1sh72x9rac8ahkya76zljql3mw7t96ywsjlzw0n';
const NODE_RETIRED = 'thor1vg2vkv68qcn3jy75vh2qz0h59essxk9hljnerd';

test('node-set helpers normalize, compare, and validate cached rows across authoritative and degraded modes', () => {
  assert.deepEqual(
    normalizeBondNodeAddresses([NODE_RETIRED.toUpperCase(), NODE_PRIMARY, NODE_PRIMARY, '', 'invalid']),
    [NODE_PRIMARY, NODE_RETIRED]
  );

  assert.equal(matchesBondNodeSet([NODE_RETIRED, NODE_PRIMARY], [NODE_PRIMARY, NODE_RETIRED]), true);
  assert.equal(matchesBondNodeSet([NODE_PRIMARY, NODE_RETIRED], [NODE_PRIMARY]), false);
  assert.equal(matchesBondNodeSet(null, [NODE_PRIMARY]), false);

  const row = { user_bond: 1000, node_addresses: [NODE_PRIMARY, NODE_RETIRED] };
  assert.equal(isBondHistoryRowFreshForNodes(row, [NODE_PRIMARY, NODE_RETIRED]), true);
  assert.equal(isBondHistoryRowFreshForNodes(row, [NODE_PRIMARY]), false);
  assert.equal(isBondHistoryRowFreshForNodes({ user_bond: 1000, node_addresses: null }, [NODE_PRIMARY]), false);

  // Degraded historical discovery must not downgrade or invalidate cached supersets/pre-migration rows,
  // but does invalidate rows missing a newly discovered node.
  assert.equal(isBondHistoryRowFreshForNodes(row, [NODE_PRIMARY], { authoritative: false }), true);
  assert.equal(
    isBondHistoryRowFreshForNodes({ user_bond: 1000, node_addresses: null }, [NODE_PRIMARY], { authoritative: false }),
    true
  );
  assert.equal(
    isBondHistoryRowFreshForNodes(
      { user_bond: 1000, node_addresses: [NODE_PRIMARY] },
      [NODE_PRIMARY, NODE_RETIRED],
      { authoritative: false }
    ),
    false
  );
});

function createMemoryBondHistoryDb(initialRows = []) {
  const rows = new Map();
  for (const row of initialRows) {
    rows.set(`${row.bond_address}:${row.scope}:${row.churn_height}`, { ...row });
  }

  async function execute(sql, params = []) {
    if (/^\s*(begin|commit|rollback)\s*$/i.test(sql)) {
      return { rows: [] };
    }
    if (/^\s*select\s+/i.test(sql) && /from bond_history/i.test(sql)) {
      const [bondAddress, scope] = params;
      const matched = Array.from(rows.values())
        .filter((row) => row.bond_address === bondAddress && row.scope === scope)
        .sort((left, right) => Number(left.churn_height) - Number(right.churn_height));
      return { rows: matched.map((row) => ({ ...row })) };
    }
    if (/^\s*insert into "bond_history"/i.test(sql)) {
      const colMatch = sql.match(/insert into "bond_history"\s*\(([^)]+)\)/i);
      const columns = colMatch[1].split(',').map((name) => name.trim().replaceAll('"', ''));
      const tupleCount = params.length / columns.length;
      for (let i = 0; i < tupleCount; i += 1) {
        const entry = {};
        columns.forEach((col, colIndex) => {
          let value = params[i * columns.length + colIndex];
          if (col === 'rates_json' && typeof value === 'string') value = JSON.parse(value);
          entry[col] = value;
        });
        const key = `${entry.bond_address}:${entry.scope}:${entry.churn_height}`;
        rows.set(key, { ...(rows.get(key) || {}), ...entry });
      }
      return { rows: [] };
    }
    if (/^\s*delete from bond_history/i.test(sql)) {
      const [bondAddress, scope, heights] = params;
      const target = new Set(heights.map((height) => Number(height)));
      for (const [key, row] of rows.entries()) {
        if (row.bond_address === bondAddress && row.scope === scope && target.has(Number(row.churn_height))) {
          rows.delete(key);
        }
      }
      return { rows: [] };
    }
    throw new Error(`Unexpected SQL in memory DB: ${sql}`);
  }

  return {
    rows,
    query: execute,
    getClient: async () => ({ query: execute, release() {} })
  };
}

test('handleBondHistory invalidates stale current-scope rows when a retired node leaves, preserves rates_json, and deletes emptied rows', async () => {
  const historicalRatesH1 = { EUR: 0.44 };
  const historicalRatesH2 = { EUR: 0.45 };
  const liveRates = { EUR: 0.50 };
  const db = createMemoryBondHistoryDb([
    // h0 only had bond on the retired node -> must be deleted once NODE_RETIRED leaves current scope
    {
      bond_address: BOND_ADDR,
      scope: 'current',
      churn_height: 100,
      churn_timestamp: 1700000100,
      rune_stack: 48000000000,
      user_bond: 48000000000,
      rune_price: 0.55,
      rates_json: { EUR: 0.43 },
      operator_fee: 0,
      node_addresses: [NODE_PRIMARY, NODE_RETIRED]
    },
    // h1 was pre-migration (node_addresses: null)
    {
      bond_address: BOND_ADDR,
      scope: 'current',
      churn_height: 200,
      churn_timestamp: 1700000200,
      rune_stack: 1147786180000,
      user_bond: 1138318860000,
      rune_price: 0.56,
      rates_json: historicalRatesH1,
      operator_fee: 0,
      node_addresses: null
    },
    // h2 was cached while NODE_RETIRED was active (+480 RUNE baked in)
    {
      bond_address: BOND_ADDR,
      scope: 'current',
      churn_height: 300,
      churn_timestamp: 1700000300,
      rune_stack: 1197850240000,
      user_bond: 1197044220000,
      rune_price: 0.57,
      rates_json: historicalRatesH2,
      operator_fee: 0,
      node_addresses: [NODE_PRIMARY, NODE_RETIRED]
    }
  ]);

  const churns = [
    { height: '50', date: String(1700000050 * 1e9) },
    { height: '100', date: String(1700000100 * 1e9) },
    { height: '200', date: String(1700000200 * 1e9) },
    { height: '300', date: String(1700000300 * 1e9) },
    { height: '400', date: String(1700000400 * 1e9) }
  ];

  // Pure NODE_PRIMARY state (no retired node 480 RUNE)
  const primaryOnlyByHeight = {
    400: { rune_stack: 1179457750000, user_bond: 1149849850000, rune_price: 0.58, operator_fee: 0 },
    300: { rune_stack: 1149850240000, user_bond: 1149044220000, rune_price: 0.57, operator_fee: 0 },
    200: { rune_stack: 1147786180000, user_bond: 1138318860000, rune_price: 0.56, operator_fee: 0 },
    100: { rune_stack: 0, user_bond: 0, rune_price: 0.55 },
    50: { rune_stack: 0, user_bond: 0, rune_price: 0.54 }
  };

  const processedCalls = [];
  const commonOptions = {
    query: db.query,
    getClient: db.getClient,
    getAllNodeAddresses: async () => ({
      current: [NODE_PRIMARY],
      all: [NODE_PRIMARY, NODE_RETIRED],
      bondTxEvents: [{ node_address: NODE_RETIRED, tx_id: 'TX1', action_height: 250 }],
      discoveryComplete: true,
      discoveryError: ''
    }),
    backfillOperatorFees: async () => ({ updated: [], complete: true, continuing: false }),
    fetchChurns: async () => churns,
    fetchRatesJson: async () => liveRates,
    processChurn: async (_addr, nodes, height, timestampSec, ratesJson) => {
      processedCalls.push({ nodes: [...nodes], height, ratesJson });
      const fixture = primaryOnlyByHeight[height];
      return {
        churn_height: height,
        churn_timestamp: timestampSec,
        rates_json: ratesJson,
        ...fixture
      };
    }
  };

  const syncUrl = new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&refresh=sync&include_bond_txs=true`);
  const firstResponse = await handleBondHistory({ headers: {} }, syncUrl, { ...commonOptions, allowSync: true });
  assert.equal(firstResponse.status, 200);
  assert.equal(firstResponse.body.has_historical, true);
  assert.deepEqual(
    firstResponse.body.history.map((row) => row.churn_height),
    [200, 300, 400]
  );

  // h300 was recomputed without the retired node's 480 RUNE -> no phantom -480 drop at h400.
  const h300 = firstResponse.body.history.find((row) => row.churn_height === 300);
  const h400 = firstResponse.body.history.find((row) => row.churn_height === 400);
  assert.equal(h300.rune_stack, 1149850240000);
  assert.equal(h400.user_bond - h300.rune_stack, -390000); // -0.0039 RUNE, not -480 RUNE

  // Historical rates_json preserved for recomputed cached rows; new h400 gets liveRates.
  assert.deepEqual(firstResponse.body.history.find((row) => row.churn_height === 200).rates_json, historicalRatesH1);
  assert.deepEqual(h300.rates_json, historicalRatesH2);
  assert.deepEqual(h400.rates_json, liveRates);

  // Emptied stale row h100 was deleted from storage; surviving rows record node_addresses.
  assert.equal(db.rows.has(`${BOND_ADDR}:current:100`), false);
  for (const height of [200, 300, 400]) {
    assert.deepEqual(db.rows.get(`${BOND_ADDR}:current:${height}`).node_addresses, [NODE_PRIMARY]);
  }

  // Second sync with the same node set skips all fresh positive heights (only checks empty tail up to zeroThreshold).
  processedCalls.length = 0;
  const secondResponse = await handleBondHistory({ headers: {} }, syncUrl, { ...commonOptions, allowSync: true });
  assert.equal(secondResponse.status, 200);
  assert.deepEqual(processedCalls.map((call) => call.height), [100, 50]);

  // Cache-only status read also detects has_historical=true from recorded node_addresses vs bondTxEvents.
  const statusUrl = new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&refresh=status&include_bond_txs=true`);
  const statusResponse = await handleBondHistory({ headers: {} }, statusUrl, {
    query: db.query,
    loadBondTxEvents: async () => [{ node_address: NODE_RETIRED, tx_id: 'TX1', action_height: 250 }]
  });
  assert.equal(statusResponse.status, 200);
  assert.equal(statusResponse.body.has_historical, true);
});

test('handleBondHistory preserves unvisited stale rows when a transient fetch failure interrupts recomputation', async () => {
  const db = createMemoryBondHistoryDb([
    {
      bond_address: BOND_ADDR,
      scope: 'current',
      churn_height: 100,
      churn_timestamp: 1700000100,
      rune_stack: 50000000000,
      user_bond: 50000000000,
      rune_price: 0.55,
      rates_json: null,
      operator_fee: 0,
      node_addresses: [NODE_PRIMARY, NODE_RETIRED]
    },
    {
      bond_address: BOND_ADDR,
      scope: 'current',
      churn_height: 200,
      churn_timestamp: 1700000200,
      rune_stack: 60000000000,
      user_bond: 60000000000,
      rune_price: 0.56,
      rates_json: null,
      operator_fee: 0,
      node_addresses: [NODE_PRIMARY, NODE_RETIRED]
    }
  ]);

  const syncUrl = new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&refresh=sync`);
  const response = await handleBondHistory({ headers: {} }, syncUrl, {
    allowSync: true,
    query: db.query,
    getClient: db.getClient,
    getAllNodeAddresses: async () => ({
      current: [NODE_PRIMARY],
      all: [NODE_PRIMARY, NODE_RETIRED],
      bondTxEvents: [],
      discoveryComplete: true,
      discoveryError: ''
    }),
    backfillOperatorFees: async () => ({ updated: [], complete: true, continuing: false }),
    fetchChurns: async () => [
      { height: '100', date: String(1700000100 * 1e9) },
      { height: '200', date: String(1700000200 * 1e9) }
    ],
    fetchRatesJson: async () => null,
    processChurn: async (_addr, _nodes, height, timestampSec) => {
      if (height === 100) return null; // transient RPC failure
      return {
        churn_height: height,
        churn_timestamp: timestampSec,
        rune_stack: 12000000000,
        user_bond: 12000000000,
        rune_price: 0.56,
        rates_json: null,
        operator_fee: 0
      };
    }
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.partial, true);
  assert.equal(response.body.stale, true);
  // h200 was recomputed & stamped; unvisited h100 was preserved with its old node_addresses for the retry.
  assert.deepEqual(db.rows.get(`${BOND_ADDR}:current:200`).node_addresses, [NODE_PRIMARY]);
  assert.deepEqual(db.rows.get(`${BOND_ADDR}:current:100`).node_addresses, [NODE_PRIMARY, NODE_RETIRED]);
});

test('handleBondHistory does not invalidate cached historical rows during degraded node discovery', async () => {
  const db = createMemoryBondHistoryDb([
    {
      bond_address: BOND_ADDR,
      scope: 'historical',
      churn_height: 200,
      churn_timestamp: 1700000200,
      rune_stack: 1197850240000,
      user_bond: 1197044220000,
      rune_price: 0.57,
      rates_json: { EUR: 0.45 },
      operator_fee: 0,
      node_addresses: [NODE_PRIMARY, NODE_RETIRED]
    }
  ]);

  let processed = 0;
  const syncUrl = new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&include_historical=true&refresh=sync`);
  const response = await handleBondHistory({ headers: {} }, syncUrl, {
    allowSync: true,
    query: db.query,
    getClient: db.getClient,
    getAllNodeAddresses: async () => ({
      current: [NODE_PRIMARY],
      all: [NODE_PRIMARY, NODE_RETIRED],
      bondTxEvents: [],
      discoveryComplete: false,
      discoveryError: 'Midgard cooldown'
    }),
    backfillOperatorFees: async () => ({ updated: [], complete: true, continuing: false }),
    fetchChurns: async () => [{ height: '200', date: String(1700000200 * 1e9) }],
    fetchRatesJson: async () => null,
    processChurn: async () => {
      processed += 1;
      return null;
    }
  });

  assert.equal(response.status, 200);
  assert.equal(processed, 0);
  assert.equal(response.body.stale, true);
  assert.deepEqual(db.rows.get(`${BOND_ADDR}:historical:200`).node_addresses, [NODE_PRIMARY, NODE_RETIRED]);
});

const postgres = { skip: !process.env.ACQUISITION_TEST_DATABASE_URL };

test('Postgres bond_history node_addresses migration supports atomic recomputation and stale row cleanup', postgres, async () => {
  const databaseUrl = process.env.ACQUISITION_TEST_DATABASE_URL;
  assert.match(new URL(databaseUrl).pathname, /^\/(?:boonetools_)?acquisition_test(?:_|$)/);
  const { default: pg } = await import('pg');
  const { readFile } = await import('node:fs/promises');
  const schema = `bond_history_invalidation_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  pool.on('connect', (client) => {
    client.query(`set search_path to ${schema}`);
  });

  try {
    await admin.query(`create schema ${schema}`);
    await admin.query(`set search_path to ${schema}`);
    for (const migration of [
      '005_bond_history.sql',
      '006_bond_history_user_bond.sql',
      '007_bond_history_rates.sql',
      '011_bond_history_scope.sql',
      '012_midgard_usage_cache.sql',
      '071_bond_operator_fees.sql',
      '081_bond_history_node_addresses.sql',
      '098_bond_slashes.sql'
    ]) {
      const sql = await readFile(new URL(`../migrations/${migration}`, import.meta.url), 'utf8');
      await admin.query(sql.replace(/^begin;|commit;\s*$/gim, '').replaceAll('public.', ''));
    }

    await admin.query(
      `insert into bond_history
         (bond_address, scope, churn_height, churn_timestamp, rune_stack, user_bond, rune_price, rates_json, operator_fee, node_addresses)
       values
         ($1, 'current', 100, 1700000100, 48000000000, 48000000000, 0.55, '{"EUR":0.43}'::jsonb, 0, $2),
         ($1, 'current', 200, 1700000200, 1197850240000, 1197044220000, 0.57, '{"EUR":0.45}'::jsonb, 0, null)`,
      [BOND_ADDR, [NODE_PRIMARY, NODE_RETIRED]]
    );

    const runQuery = async (sql, params = []) => {
      const client = await pool.connect();
      try {
        await client.query(`set search_path to ${schema}`);
        return await client.query(sql, params);
      } finally {
        client.release();
      }
    };
    const getClient = async () => {
      const client = await pool.connect();
      await client.query(`set search_path to ${schema}`);
      return client;
    };

    const syncUrl = new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&refresh=sync`);
    const processedHeights = [];
    const opts = {
      allowSync: true,
      query: runQuery,
      getClient,
      getAllNodeAddresses: async () => ({
        current: [NODE_PRIMARY],
        all: [NODE_PRIMARY, NODE_RETIRED],
        bondTxEvents: [],
        discoveryComplete: true,
        discoveryError: ''
      }),
      backfillOperatorFees: async () => ({ updated: [], complete: true, continuing: false }),
      fetchChurns: async () => [
        { height: '50', date: String(1700000050 * 1e9) },
        { height: '100', date: String(1700000100 * 1e9) },
        { height: '200', date: String(1700000200 * 1e9) }
      ],
      fetchRatesJson: async () => ({ EUR: 0.50 }),
      processChurn: async (_addr, _nodes, height, timestampSec, ratesJson) => {
        processedHeights.push(height);
        if (height === 200) {
          return {
            churn_height: 200,
            churn_timestamp: timestampSec,
            rune_stack: 1149850240000,
            user_bond: 1149044220000,
            rune_price: 0.57,
            rates_json: ratesJson,
            operator_fee: 0
          };
        }
        return {
          churn_height: height,
          churn_timestamp: timestampSec,
          rune_stack: 0,
          user_bond: 0,
          rune_price: 0.55,
          rates_json: ratesJson
        };
      }
    };

    const res1 = await handleBondHistory({ headers: {} }, syncUrl, opts);
    assert.equal(res1.status, 200);
    assert.deepEqual(res1.body.history.map((row) => row.churn_height), [200]);

    const stored = (await runQuery(
      `select churn_height, rune_stack, rates_json, node_addresses
       from bond_history
       where bond_address = $1 and scope = 'current'
       order by churn_height asc`,
      [BOND_ADDR]
    )).rows;
    assert.equal(stored.length, 1);
    assert.equal(Number(stored[0].churn_height), 200);
    assert.equal(Number(stored[0].rune_stack), 1149850240000);
    assert.deepEqual(stored[0].rates_json, { EUR: 0.45 });
    assert.deepEqual(stored[0].node_addresses, [NODE_PRIMARY]);

    processedHeights.length = 0;
    const res2 = await handleBondHistory({ headers: {} }, syncUrl, opts);
    assert.equal(res2.status, 200);
    assert.deepEqual(processedHeights, [100, 50]);
  } finally {
    await pool.end();
    await admin.query(`drop schema if exists ${schema} cascade`);
    await admin.end();
  }
});

test('handleBondHistory blocks public HTTP refresh=sync, pre-filters non-bonded current addresses, and rate-limits cold historical enqueues', async () => {
  const db = createMemoryBondHistoryDb();
  let enqueued = 0;

  const blocked = await handleBondHistory(
    { headers: {} },
    new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&refresh=sync`),
    { query: db.query, enqueueBondHistoryRefresh: async () => { enqueued += 1; } }
  );
  assert.equal(blocked.status, 403);
  assert.equal(enqueued, 0);

  const nonBondedCurrent = await handleBondHistory(
    { headers: {} },
    new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}`),
    {
      query: db.query,
      getCoreNodes: async () => [{ node_address: NODE_PRIMARY, bond_providers: { providers: [] } }],
      enqueueBondHistoryRefresh: async () => { enqueued += 1; }
    }
  );
  assert.equal(nonBondedCurrent.status, 404);
  assert.equal(enqueued, 0);

  const coldHistoricalLimited = await handleBondHistory(
    { headers: {} },
    new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&include_historical=true`),
    {
      query: db.query,
      isColdHistoricalEnqueueAllowed: async () => false,
      enqueueBondHistoryRefresh: async () => { enqueued += 1; }
    }
  );
  assert.equal(coldHistoricalLimited.status, 429);
  assert.equal(enqueued, 0);
});

test('currentChurns reuses core snapshot churns and isFreshBondTxSync uses 24h TTL with churn invalidation', async () => {
  let fallbackCalls = 0;
  const freshCore = {
    stale: false,
    freshUntil: new Date(Date.now() + 60_000).toISOString(),
    payload: {
      churns: [{ height: '25000000', date: String(1770000000 * 1e9) }],
      field_meta: { churns: { status: 'fresh', fetched_at: new Date().toISOString() } }
    }
  };
  const reused = await currentChurns({
    getCoreSnapshot: async () => freshCore,
    fetchChurns: async () => { fallbackCalls += 1; return []; }
  });
  assert.equal(reused.length, 1);
  assert.equal(fallbackCalls, 0);

  const fallback = await currentChurns({
    getCoreSnapshot: async () => null,
    fetchChurns: async () => { fallbackCalls += 1; return [{ height: '1', date: '1' }]; }
  });
  assert.equal(fallback.length, 1);
  assert.equal(fallbackCalls, 1);

  assert.equal(BOND_TX_EVENT_SYNC_TTL_MS, 24 * 60 * 60 * 1000);
  const nowMs = Date.parse('2026-10-20T20:00:00Z');
  const syncedAt = '2026-10-20T08:00:00Z';
  assert.equal(isFreshBondTxSync({ synced_at: syncedAt, complete: true }, { nowMs }), true);
  assert.equal(
    isFreshBondTxSync({ synced_at: syncedAt, complete: true }, { nowMs, latestChurnTimestampMs: Date.parse('2026-10-20T09:00:00Z') }),
    false,
    'a newer churn after synced_at must trigger rescan'
  );
  assert.equal(
    isFreshBondTxSync({ synced_at: syncedAt, complete: true }, { nowMs: nowMs + 20 * 60 * 60 * 1000 }),
    false,
    'sync older than 24h expires'
  );
});

test('handleBondHistory caps processChurn work per pass and preserves unvisited stale rows with churn_backfill_pending', async () => {
  assert.equal(MAX_CHURNS_PER_PASS, 20);
  const db = createMemoryBondHistoryDb([
    {
      bond_address: BOND_ADDR,
      scope: 'current',
      churn_height: 100,
      churn_timestamp: 1700000100,
      rune_stack: 10000000000,
      user_bond: 10000000000,
      rune_price: 1,
      rates_json: null,
      operator_fee: 0,
      node_addresses: [NODE_PRIMARY, NODE_RETIRED]
    }
  ]);

  const processed = [];
  const res = await handleBondHistory(
    { headers: {} },
    new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&refresh=sync`),
    {
      allowSync: true,
      maxChurnsPerPass: 2,
      query: db.query,
      getClient: db.getClient,
      getAllNodeAddresses: async () => ({
        current: [NODE_PRIMARY],
        all: [NODE_PRIMARY, NODE_RETIRED],
        bondTxEvents: [],
        discoveryComplete: true,
        discoveryError: ''
      }),
      backfillOperatorFees: async () => ({ updated: [], complete: true, continuing: false }),
      fetchChurns: async () => [100, 200, 300, 400].map((height) => ({
        height: String(height),
        date: String((1700000000 + height) * 1e9)
      })),
      fetchRatesJson: async () => null,
      processChurn: async (_addr, _nodes, height, timestampSec) => {
        processed.push(height);
        return {
          churn_height: height,
          churn_timestamp: timestampSec,
          rune_stack: 10000000000,
          user_bond: 10000000000,
          rune_price: 1,
          rates_json: null,
          operator_fee: 0
        };
      }
    }
  );

  assert.equal(res.status, 200);
  assert.deepEqual(processed, [400, 300]);
  assert.equal(res.body.churn_backfill_pending, true);
  assert.equal(res.body.stale, undefined);
  assert.ok(db.rows.has(`${BOND_ADDR}:current:100`), 'unvisited stale row preserved until later pass');
});

test('handleBondHistory stops cleanly at RPC archive retention without marking pruned older rows stale', async () => {
  const db = createMemoryBondHistoryDb([
    {
      bond_address: BOND_ADDR,
      scope: 'current',
      churn_height: 100,
      churn_timestamp: 1700000100,
      rune_stack: 50000000000,
      user_bond: 50000000000,
      rune_price: 0.55,
      rates_json: null,
      operator_fee: null,
      node_addresses: [NODE_PRIMARY]
    }
  ]);

  const res = await handleBondHistory(
    { headers: {} },
    new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&refresh=sync`),
    {
      allowSync: true,
      query: db.query,
      getClient: db.getClient,
      getAllNodeAddresses: async () => ({
        current: [NODE_PRIMARY],
        all: [NODE_PRIMARY],
        bondTxEvents: [],
        discoveryComplete: true,
        discoveryError: ''
      }),
      backfillOperatorFees: async () => ({ updated: [], complete: false, continuing: false, archiveUnavailable: true }),
      fetchChurns: async () => [
        { height: '50', date: String(1700000050 * 1e9) },
        { height: '100', date: String(1700000100 * 1e9) },
        { height: '200', date: String(1700000200 * 1e9) }
      ],
      fetchRatesJson: async () => null,
      processChurn: async (_addr, _nodes, height, timestampSec, _ratesJson, churnOptions) => {
        if (height === 50) {
          churnOptions?.onArchiveUnavailable?.(height, new Error('height 50 is not available, lowest height is 100'));
          return null;
        }
        return {
          churn_height: height,
          churn_timestamp: timestampSec,
          rune_stack: 60000000000,
          user_bond: 60000000000,
          rune_price: 0.56,
          rates_json: null,
          operator_fee: '0'
        };
      }
    }
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.archive_unavailable, true);
  assert.equal(res.body.stale, undefined);
  assert.equal(res.body.partial, undefined);
  assert.equal(res.body.warning, undefined);
  assert.deepEqual(res.body.history.map((row) => row.churn_height), [100, 200]);
  assert.equal(res.body.history[0].operator_fee, null, 'pruned older operator fee stays null, never fabricated as zero');
});

test('handleBondHistory returns 200 empty history without requeuing when an empty refresh already completed after the latest churn', async () => {
  const db = createMemoryBondHistoryDb();
  let enqueued = 0;
  const activeNodes = [{
    node_address: NODE_PRIMARY,
    bond_providers: { providers: [{ bond_address: BOND_ADDR, bond: '50000000000' }] }
  }];
  const coreAfterChurn = {
    payload: {
      churns: [{ height: '29081664', date: String(1797200000 * 1e9) }]
    }
  };

  // Fresh completed empty refresh (completed after latest churn) returns 200 [] without re-queuing.
  const freshEmpty = await handleBondHistory(
    { headers: {} },
    new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&include_bond_txs=true`),
    {
      query: db.query,
      getCoreNodes: async () => activeNodes,
      getCoreSnapshot: async () => coreAfterChurn,
      loadBondTxEvents: async () => [],
      getBondHistoryRefreshState: async () => ({
        status: 'completed',
        completed_at: new Date(1797200060 * 1000).toISOString()
      }),
      enqueueBondHistoryRefresh: async () => { enqueued += 1; }
    }
  );
  assert.equal(freshEmpty.status, 200);
  assert.deepEqual(freshEmpty.body.history, []);
  assert.equal(freshEmpty.body.refresh_status, undefined);
  assert.equal(enqueued, 0);

  // refresh=status also returns 200 [] once the worker finishes an empty address.
  const statusDone = await handleBondHistory(
    { headers: {} },
    new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&refresh=status`),
    {
      query: db.query,
      loadBondTxEvents: async () => [],
      getBondHistoryRefreshState: async () => ({
        status: 'completed',
        completed_at: new Date(1797200060 * 1000).toISOString()
      })
    }
  );
  assert.equal(statusDone.status, 200);
  assert.deepEqual(statusDone.body.history, []);

  // Once a newer churn arrives after completed_at, a normal read re-enqueues (202 queued).
  const staleEmpty = await handleBondHistory(
    { headers: {} },
    new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}`),
    {
      query: db.query,
      getCoreNodes: async () => activeNodes,
      getCoreSnapshot: async () => ({
        payload: { churns: [{ height: '29125000', date: String(1797500000 * 1e9) }] }
      }),
      getBondHistoryRefreshState: async () => ({
        status: 'completed',
        completed_at: new Date(1797200060 * 1000).toISOString()
      }),
      enqueueBondHistoryRefresh: async () => { enqueued += 1; }
    }
  );
  assert.equal(staleEmpty.status, 202);
  assert.equal(staleEmpty.body.refresh_status, 'queued');
  assert.equal(enqueued, 1);
});

test('direct bond slash detection isolates bond_cost shortfalls while ignoring unbonds, rebonds, operator removals, and bond-yield payouts', async () => {
  const addr = 'thor1fkd9rm6fkehrk3phupq7c2vsef0xqv448j7j9y';
  const nodeA = 'thor1j5u2axcf8ud2sa8zvmnz3xny2p5r0qvxf49yap';
  const nodeB = 'thor1d7rerzkzus2t6v2yv9wuw9xg8a8aqse8p6nvm8';
  const makeNode = (nodeAddress, myBond, award = 0, bps = 0, status = 'Active') => ({
    node_address: nodeAddress,
    status,
    current_award: String(award),
    bond_providers: {
      node_operator_fee: '0',
      providers: myBond > 0
        ? [{ bond_address: addr, bond: String(myBond), ...(bps ? { bps } : {}) }]
        : [{ bond_address: 'thor1other', bond: String(1000e8) }]
    }
  });

  // 1) Pure direct bond slash (-52.71 RUNE) with zero unbonds on Active node.
  const pureSlash = computeChurnBondSlash({
    bondAddress: addr,
    prevNodesByAddress: new Map([[nodeA, makeNode(nodeA, 9640e8, 20.78e8)]]),
    curNodesByAddress: new Map([[nodeA, makeNode(nodeA, 9608.07e8, 13.74e8)]]),
    bondTxEvents: [],
    prevHeight: 20505630,
    churnHeight: 20548830
  });
  assert.equal(pureSlash, Math.round(52.71e8));

  // 2) Mid-churn entry with bond adds (+15,700.93) and -10.71 RUNE direct slash (actual 15,690.22).
  const midChurnEvents = [
    {
      action_height: 27391179,
      action_type: 'bond',
      node_address: nodeB,
      raw_action: { type: 'bond', in: [{ address: addr, coins: [{ amount: String(Math.round(13500.93e8)) }] }], metadata: { bond: { nodeAddress: nodeB } } }
    },
    {
      action_height: 27564567,
      action_type: 'bond',
      node_address: nodeB,
      raw_action: { type: 'bond', in: [{ address: addr, coins: [{ amount: String(Math.round(2200e8)) }] }], metadata: { bond: { nodeAddress: nodeB } } }
    }
  ];
  const midChurnSlash = computeChurnBondSlash({
    bondAddress: addr,
    prevNodesByAddress: new Map([[nodeB, makeNode(nodeB, 0, 0)]]),
    curNodesByAddress: new Map([[nodeB, makeNode(nodeB, Math.round(15690.22e8), Math.round(320.29e8))]]),
    bondTxEvents: midChurnEvents,
    prevHeight: 26771307,
    churnHeight: 27633978
  });
  assert.equal(midChurnSlash, Math.round(10.71e8));

  // 3) User unbond + outgoing rebond are accounted for and never flagged as slashes.
  const transferEvents = [
    {
      action_height: 21000100,
      action_type: 'unbond',
      node_address: nodeA,
      raw_action: { type: 'unbond', out: [{ address: addr, coins: [{ amount: String(500e8) }] }], metadata: { bond: { nodeAddress: nodeA } } }
    },
    {
      action_height: 21000200,
      action_type: 'rebond',
      node_address: nodeA,
      raw_action: {
        type: 'rebond',
        in: [{ address: addr, coins: [{ amount: String(250e8) }] }],
        metadata: { rebond: { nodeAddress: nodeA, newBondAddress: 'thor1recipient' } }
      }
    }
  ];
  const { deltasByNode } = extractNodeBondActionDeltas(addr, transferEvents, 21000000, 21050000);
  assert.equal(deltasByNode.get(nodeA), -750e8);
  const noSlashAfterTransfers = computeChurnBondSlash({
    bondAddress: addr,
    prevNodesByAddress: new Map([[nodeA, makeNode(nodeA, 10000e8, 50e8)]]),
    curNodesByAddress: new Map([[nodeA, makeNode(nodeA, 9300e8, 40e8)]]),
    bondTxEvents: transferEvents,
    prevHeight: 21000000,
    churnHeight: 21050000
  });
  assert.equal(noSlashAfterTransfers, 0);

  // 4) Bond Yield payout (100% bps=10000) does not compound into user_bond and is never flagged as a slash.
  const yieldSnap = extractProviderNodeSnapshot(makeNode(nodeA, 10000e8, 100e8, 10000), addr);
  assert.equal(yieldSnap.reward, 100e8);
  assert.equal(yieldSnap.rebonded, 0);
  const noSlashWithYield = computeChurnBondSlash({
    bondAddress: addr,
    prevNodesByAddress: new Map([[nodeA, makeNode(nodeA, 10000e8, 100e8, 10000)]]),
    curNodesByAddress: new Map([[nodeA, makeNode(nodeA, 10000e8, 80e8, 10000)]]),
    bondTxEvents: [],
    prevHeight: 29000000,
    churnHeight: 29043200
  });
  assert.equal(noSlashWithYield, 0);

  // 5) Operator full removal (cur.bond === 0) and sub-0.1 RUNE gas dust produce zero slash.
  const noSlashRemoval = computeChurnBondSlash({
    bondAddress: addr,
    prevNodesByAddress: new Map([[nodeA, makeNode(nodeA, 10000e8, 0)]]),
    curNodesByAddress: new Map([[nodeA, makeNode(nodeA, 0, 0)]]),
    bondTxEvents: [],
    prevHeight: 26771307,
    churnHeight: 27633978
  });
  assert.equal(noSlashRemoval, 0);
  const noSlashDust = computeChurnBondSlash({
    bondAddress: addr,
    prevNodesByAddress: new Map([[nodeA, makeNode(nodeA, 10000e8, 0)]]),
    curNodesByAddress: new Map([[nodeA, makeNode(nodeA, 10000e8 - (BOND_SLASH_MIN_TOR - 1), 0)]]),
    bondTxEvents: [],
    prevHeight: 29000000,
    churnHeight: 29043200
  });
  assert.equal(noSlashDust, 0);

  // 6) Legacy sync state with includes_unbonds: false forces a one-time full rescan.
  const nowMs = Date.parse('2026-10-20T20:00:00Z');
  assert.equal(
    isFreshBondTxSync({ synced_at: '2026-10-20T19:00:00Z', complete: true, includes_unbonds: false }, { nowMs }),
    false
  );
  assert.equal(
    isFreshBondTxSync({ synced_at: '2026-10-20T19:00:00Z', complete: true, includes_unbonds: true }, { nowMs }),
    true
  );

  // 7) backfillBondSlashes skips uncached zero-bond nodes when cached snapshots cover row.user_bond.
  const rows = [
    { churn_height: 20505630, user_bond: 9640e8, rune_stack: 9660.78e8, bond_slash: null, node_addresses: null },
    { churn_height: 20548830, user_bond: 9608.07e8, rune_stack: 9621.81e8, bond_slash: null, node_addresses: null }
  ];
  const rpcCalls = [];
  const backfill = await backfillBondSlashes(addr, [nodeA, nodeB], rows, [], {
    bondTxComplete: true,
    loadNode: async (node, height, opts) => {
      if (node === nodeA && height === 20548829) return makeNode(nodeA, 9608.07e8, 13.74e8);
      if (node === nodeA && height === 20505629) return makeNode(nodeA, 9640e8, 20.78e8);
      if (opts?.cacheOnly) return null;
      rpcCalls.push(`${node}:${height}`);
      return null;
    }
  });
  assert.equal(backfill.complete, true);
  assert.deepEqual(rpcCalls, [], 'must not fetch uncached zero-bond nodes when cache covers user_bond');
  assert.equal(rows[0].bond_slash, 0);
  assert.equal(rows[1].bond_slash, Math.round(52.71e8));

  // 8) handleBondHistory persists and serves bond_slash in the normalized response.
  const db = createMemoryBondHistoryDb([
    {
      bond_address: BOND_ADDR, scope: 'current', churn_height: 100, churn_timestamp: 1700000100,
      rune_stack: 10000e8, user_bond: 9950e8, rune_price: 1, rates_json: null,
      operator_fee: 0, bond_slash: null, node_addresses: [NODE_PRIMARY]
    },
    {
      bond_address: BOND_ADDR, scope: 'current', churn_height: 200, churn_timestamp: 1700259300,
      rune_stack: 10010e8, user_bond: 9989e8, rune_price: 1, rates_json: null,
      operator_fee: 0, bond_slash: null, node_addresses: [NODE_PRIMARY]
    }
  ]);
  const res = await handleBondHistory(
    { headers: {} },
    new URL(`http://127.0.0.1/bond-history?bond_address=${BOND_ADDR}&refresh=sync`),
    {
      allowSync: true,
      query: db.query,
      getClient: db.getClient,
      getAllNodeAddresses: async () => ({
        current: [NODE_PRIMARY], all: [NODE_PRIMARY], bondTxEvents: [], discoveryComplete: true, includesUnbonds: true, discoveryError: ''
      }),
      backfillOperatorFees: async () => ({ updated: [], complete: true, continuing: false }),
      backfillBondSlashes: async (_a, _n, targetRows) => {
        targetRows[0].bond_slash = 0;
        targetRows[1].bond_slash = 11e8;
        return { updated: targetRows, complete: true, continuing: false, archiveUnavailable: false };
      },
      fetchChurns: async () => [
        { height: '100', date: String(1700000100 * 1e9) },
        { height: '200', date: String(1700259300 * 1e9) }
      ],
      fetchRatesJson: async () => null
    }
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.history.map((r) => r.bond_slash), [0, 11e8]);
});
