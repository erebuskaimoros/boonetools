import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MIDGARD_BASES,
  fetchMidgardActions,
  fetchMidgardBond,
  fetchMidgardChurns,
  fetchMidgardHealth,
  midgardHealthExpiryMs
} from '../src/shared/midgard.js';

const TEST_MIDGARD_BASES = [
  MIDGARD_BASES[0],
  'https://midgard-fallback.example/v2'
];

function createResponse({
  body,
  status = 200,
  statusText = 'OK',
  headers = { 'content-type': 'application/json' }
}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: {
      get(name) {
        return headers[String(name || '').toLowerCase()] || null;
      }
    },
    async text() {
      return body;
    }
  };
}

test('fetchMidgardBond falls back when the primary bond endpoint fails', async () => {
  const originalFetch = globalThis.fetch;
  const [primary, fallback] = TEST_MIDGARD_BASES;
  const calls = [];

  globalThis.fetch = async (url) => {
    calls.push(url);

    if (url === `${primary}/bonds/thor1test`) {
      return createResponse({
        body: JSON.stringify({ error: 'upstream failure' }),
        status: 500,
        statusText: 'Internal Server Error'
      });
    }

    if (url === `${fallback}/bonds/thor1test`) {
      return createResponse({
        body: JSON.stringify({
          nodes: [{ address: 'thor1node', bond: '250000000' }]
        })
      });
    }

    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const payload = await fetchMidgardBond('thor1test', { bases: TEST_MIDGARD_BASES });
    assert.equal(payload.nodes[0].address, 'thor1node');
    assert.deepEqual(calls, [
      `${primary}/bonds/thor1test`,
      `${fallback}/bonds/thor1test`
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchMidgardActions falls back when the primary returns invalid JSON', async () => {
  const originalFetch = globalThis.fetch;
  const [primary, fallback] = TEST_MIDGARD_BASES;
  const calls = [];

  globalThis.fetch = async (url) => {
    calls.push(url);

    if (url === `${primary}/actions?address=thor1test&type=bond&limit=50&offset=0`) {
      return createResponse({
        body: '{"actions":',
        status: 200
      });
    }

    if (url === `${fallback}/actions?address=thor1test&type=bond&limit=50&offset=0`) {
      return createResponse({
        body: JSON.stringify({
          actions: [{ height: '123', metadata: { bond: { nodeAddress: 'thor1node' } } }]
        })
      });
    }

    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const payload = await fetchMidgardActions({
      address: 'thor1test',
      type: 'bond',
      limit: 50,
      offset: 0
    }, { bases: TEST_MIDGARD_BASES });

    assert.equal(payload.actions.length, 1);
    assert.deepEqual(calls, [
      `${primary}/actions?address=thor1test&type=bond&limit=50&offset=0`,
      `${fallback}/actions?address=thor1test&type=bond&limit=50&offset=0`
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchMidgardActions stops when the primary is rate-limited', async () => {
  const originalFetch = globalThis.fetch;
  const [primary] = MIDGARD_BASES;
  const calls = [];

  globalThis.fetch = async (url) => {
    calls.push(url);

    if (url === `${primary}/actions?address=thor1test&type=bond&limit=50&offset=0`) {
      return createResponse({
        body: 'Slow down you have hit your daily request limit',
        status: 429,
        statusText: 'Too Many Requests'
      });
    }

    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    await assert.rejects(
      () => fetchMidgardActions({
        address: 'thor1test',
        type: 'bond',
        limit: 50,
        offset: 0
      }),
      /429|Too Many Requests/
    );
    assert.deepEqual(calls, [
      `${primary}/actions?address=thor1test&type=bond&limit=50&offset=0`
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchMidgardChurns falls back when the primary returns malformed JSON', async () => {
  const originalFetch = globalThis.fetch;
  const [primary, fallback] = TEST_MIDGARD_BASES;
  const calls = [];

  globalThis.fetch = async (url) => {
    calls.push(url);

    if (url === `${primary}/churns`) {
      return createResponse({
        body: '',
        status: 200
      });
    }

    if (url === `${fallback}/churns`) {
      return createResponse({
        body: JSON.stringify([{ height: '123', date: '123000000000' }])
      });
    }

    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const payload = await fetchMidgardChurns({ bases: TEST_MIDGARD_BASES });
    assert.equal(payload.length, 1);
    assert.deepEqual(calls, [
      `${primary}/churns`,
      `${fallback}/churns`
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchMidgardHealth shares a 5m UTC-boundary watermark, forces live budget, and respects minWatermarkMs', async () => {
  const store = new Map();
  const calls = [];
  const fakeClient = { query: async () => ({ rows: [] }) };
  const loadCached = async (_db, ns, identity, { nowMs }) => {
    const entry = store.get(`${ns}:${JSON.stringify(identity)}`);
    if (!entry || Date.parse(entry.expiresAt) <= nowMs) return null;
    return entry;
  };
  const saveCached = async (_db, record) => {
    store.set(`${record.namespace}:${JSON.stringify(record.identity)}`, record);
    return record;
  };
  const acquire = async (db, options) => {
    const key = `${options.namespace}:${JSON.stringify(options.identity)}`;
    const nowMs = options.nowMs();
    const existing = !options.force && store.get(key);
    if (existing && Date.parse(existing.expiresAt) > nowMs) return existing;
    const payload = await options.load(db);
    const saved = {
      payload,
      observedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + options.ttlMs).toISOString()
    };
    store.set(key, saved);
    return saved;
  };

  let clock = Date.parse('2026-10-20T12:00:05Z');
  const fetchMidgard = async (route, opts) => {
    calls.push({ route, bases: opts.bases, budgetClass: opts.midgardBudgetClass });
    return {
      database: true,
      inSync: true,
      lastAggregated: { height: 28000001, timestamp: Math.floor((clock - 2_000) / 1000) }
    };
  };

  const first = await fetchMidgardHealth(fakeClient, {
    bases: ['https://midgard-a.example/v2'],
    midgardBudgetClass: 'bulk',
    now: () => clock,
    loadCached,
    saveCached,
    acquire,
    fetchMidgard
  });
  assert.equal(first.lastAggregated.height, 28000001);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].budgetClass, 'live');
  assert.deepEqual(calls[0].bases, ['https://midgard-a.example/v2']);

  // Second caller inside the same 5-minute UTC window hits cache (0 upstream calls).
  clock = Date.parse('2026-10-20T12:02:00Z');
  const cached = await fetchMidgardHealth(fakeClient, {
    bases: ['https://midgard-a.example/v2'],
    now: () => clock,
    minWatermarkMs: Date.parse('2026-10-20T12:00:00Z'),
    loadCached,
    saveCached,
    acquire,
    fetchMidgard
  });
  assert.equal(cached.lastAggregated.height, 28000001);
  assert.equal(calls.length, 1);

  // Caller requiring a newer watermark after >30s bypasses cache; different base isolates provenance.
  const newer = await fetchMidgardHealth(fakeClient, {
    bases: ['https://midgard-a.example/v2'],
    now: () => clock,
    minWatermarkMs: Date.parse('2026-10-20T12:01:30Z'),
    loadCached,
    saveCached,
    acquire,
    fetchMidgard
  });
  assert.equal(calls.length, 2);
  assert.equal(newer.lastAggregated.timestamp, Math.floor((clock - 2_000) / 1000));

  // Within the 30s retry floor, a lagging watermark does not hammer upstream.
  clock = Date.parse('2026-10-20T12:02:10Z');
  await fetchMidgardHealth(fakeClient, {
    bases: ['https://midgard-a.example/v2'],
    now: () => clock,
    minWatermarkMs: Date.parse('2026-10-20T12:02:05Z'),
    loadCached,
    saveCached,
    acquire,
    fetchMidgard
  });
  assert.equal(calls.length, 2);

  // Unhealthy / lagging health responses shorten expiry to 30s.
  const lagExpiry = midgardHealthExpiryMs(
    { database: true, inSync: false, lastAggregated: { height: 1, timestamp: Math.floor(clock / 1000) } },
    clock
  );
  assert.equal(lagExpiry, clock + 30_000);

  // Direct fallback when no DB client is supplied.
  const direct = await fetchMidgardHealth(null, {
    bases: ['https://midgard-b.example/v2'],
    midgardBudgetClass: 'bulk',
    fetchMidgard
  });
  assert.equal(direct.database, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].budgetClass, 'live');
});
