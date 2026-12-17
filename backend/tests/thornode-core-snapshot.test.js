import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BRUNE_STATE_QUERY_PATH,
  MIMIR_DISAGREEMENT_COOLDOWN_MS,
  THORNODE_CORE_FIELDS,
  buildTargetedThorNodeCoreSnapshot,
  buildThorNodeCoreSnapshot,
  diffMimirKeys,
  extractCosmosBlockHeight,
  hasInboundMimirHaltDisagreement,
  isThorNodeCoreFieldUsable,
  isThorNodeCoreSnapshotStale,
  refreshThorNodeCoreFields
} from '../src/shared/thornode-core-snapshot.js';

const START = new Date('2026-07-27T12:00:00.000Z');

function payloadFor(path) {
  if (path === '/thorchain/lastblock') return [{ chain: 'BTC', thorchain: 27957812 }];
  if (path === '/cosmos/bank/v1beta1/supply/by_denom?denom=rune') {
    return { amount: { denom: 'rune', amount: '35402165993252075' } };
  }
  if (path === '/thorchain/tcy_protocol_owned') return { amount: '507395836152733' };
  if (path === '/thorchain/balance/module/tcy_claim') {
    return {
      name: 'tcy_claim',
      address: 'thor1ss8rrf3twa20kf9frdyru05dmu2kg9ll2efcyd',
      coins: [{ denom: 'tcy', amount: '2559955233122028' }, { denom: 'rune', amount: '1481075260' }]
    };
  }
  if (path === '/thorchain/mimir') return { HALTTRADING: 0 };
  if (path === '/thorchain/mimir/nodes_all') return { mimirs: [] };
  if (path === '/thorchain/network') return { rune_price_in_tor: '100000000' };
  if (path === '/thorchain/oracle/prices') return { prices: [{ symbol: 'RUNE', price: '1' }] };
  if (path === BRUNE_STATE_QUERY_PATH) {
    return {
      data: {
        minted: '481428186906437',
        nodes: {
          bond: '454570029202384',
          capacity: '432739617666884',
          nodes: [{ addr: 'thor1active', bond: '1000000000000', capacity: '20000000000000', fee: '0.2', weight: '0.992', status: 'active', is_leaving: false }]
        }
      }
    };
  }
  if (path === '/thorchain/constants') return { int_64_values: {} };
  if (path === '/thorchain/version') return { current: '3.21.0' };
  return [];
}

function scannerPayload(diff = 2) {
  return [{
    node_address: 'thor1active',
    scanner: { SOL: { chain_height: 400_000_000, scanner_height_diff: diff } }
  }];
}

test('durable core snapshot staggers fields by their volatility', async () => {
  const firstCalls = [];
  let scannerCalls = 0;
  let midgardNetworkCalls = 0;
  const first = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async (path) => {
      firstCalls.push(path);
      return payloadFor(path);
    },
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => {
      midgardNetworkCalls += 1;
      return { nextChurnHeight: '123456' };
    },
    fetchBifrostScannerInfo: async () => {
      scannerCalls += 1;
      return scannerPayload();
    }
  });
  assert.equal(firstCalls.length, THORNODE_CORE_FIELDS.filter((field) => field.provider === 'thornode').length);
  assert.equal(scannerCalls, 1);
  assert.equal(midgardNetworkCalls, 1);
  assert.equal(first.midgard_network.nextChurnHeight, '123456');
  assert.equal(first.stale, false);

  const secondCalls = [];
  const second = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 60_001),
    previousSnapshot: first,
    fetchThorchain: async (path) => {
      secondCalls.push(path);
      return payloadFor(path);
    },
    fetchMidgardChurns: async () => {
      throw new Error('churns should not be due');
    },
    fetchMidgardNetwork: async () => {
      throw new Error('Midgard network should not be due');
    },
    fetchBifrostScannerInfo: async () => {
      throw new Error('scanners should not be due');
    }
  });
  assert.deepEqual(secondCalls, ['/thorchain/lastblock', '/thorchain/inbound_addresses']);
  assert.equal(second.stale, false);
  assert.deepEqual(second.nodes, first.nodes);
});

test('upgrade proposals join the core snapshot on their 30m safety-net cadence and store no proposal as empty', async () => {
  const fetchAll = (calls) => async (path) => {
    calls.push(path);
    return path === '/thorchain/upgrade_proposals' ? null : payloadFor(path);
  };
  const providers = { fetchMidgardChurns: async () => [], fetchMidgardNetwork: async () => ({}),
    fetchBifrostScannerInfo: async () => scannerPayload() };
  const first = await buildThorNodeCoreSnapshot({ ...providers, now: () => START, fetchThorchain: fetchAll([]) });
  assert.deepEqual(first.upgrade_proposals, []);
  const minuteCalls = [];
  const minute = await buildThorNodeCoreSnapshot({ ...providers, previousSnapshot: first,
    now: () => new Date(START.getTime() + 60_001), fetchThorchain: fetchAll(minuteCalls) });
  assert.equal(minuteCalls.includes('/thorchain/upgrade_proposals'), false);
  const laterCalls = [];
  await buildThorNodeCoreSnapshot({ ...providers, previousSnapshot: minute,
    now: () => new Date(START.getTime() + 1_800_001), fetchThorchain: fetchAll(laterCalls) });
  assert.equal(laterCalls.includes('/thorchain/upgrade_proposals'), true);
});

test('durable core snapshot preserves values but marks provider-total failure stale', async () => {
  const first = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async (path) => payloadFor(path),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });
  const failed = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 60_001),
    previousSnapshot: first,
    fetchThorchain: async () => { throw new Error('temporarily blocked'); },
    fetchMidgardChurns: async () => [],
    fetchBifrostScannerInfo: async () => scannerPayload()
  });
  assert.equal(failed.stale, true);
  assert.deepEqual(failed.lastblock, first.lastblock);
  assert.match(failed.warnings.join(' '), /reused last successful value/);
});

test('durable core snapshot rejects an empty oracle price set and reuses the last-good value', async () => {
  const first = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async (path) => payloadFor(path),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });
  const refreshed = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 120_001),
    previousSnapshot: first,
    fetchThorchain: async (path) => (
      path === '/thorchain/oracle/prices' ? { prices: [] } : payloadFor(path)
    ),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });

  assert.deepEqual(refreshed.oracle_prices, first.oracle_prices);
  assert.equal(refreshed.field_meta.oracle_prices.status, 'reused');
  assert.match(refreshed.warnings.join(' '), /oracle\/prices.*reused last successful value/);
});

test('durable core snapshot does not reuse an already-invalid oracle price set', async () => {
  const previous = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async (path) => payloadFor(path),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });
  previous.oracle_prices = { prices: [] };
  const refreshed = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 120_001),
    previousSnapshot: previous,
    fetchThorchain: async (path) => (
      path === '/thorchain/oracle/prices' ? { prices: [] } : payloadFor(path)
    ),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });

  assert.equal(Object.hasOwn(refreshed, 'oracle_prices'), false);
  assert.equal(refreshed.field_meta.oracle_prices.status, 'error');
  assert.doesNotMatch(refreshed.warnings.join(' '), /oracle\/prices.*reused last successful value/);
});

test('durable core snapshot refuses a first publication without required THORNode fields', async () => {
  await assert.rejects(() => buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async () => { throw new Error('blocked'); },
    fetchMidgardChurns: async () => [{ height: 1 }],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => scannerPayload()
  }), /missing required fields/);
});

test('scanner refresh failure reuses last-good scanner data without staling the THORNode lane', async () => {
  const first = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async (path) => payloadFor(path),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => scannerPayload(3)
  });
  const failed = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 300_001),
    previousSnapshot: first,
    fetchThorchain: async (path) => payloadFor(path),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => { throw new Error('scanner aggregate unavailable'); }
  });

  assert.equal(failed.stale, false);
  assert.equal(failed.partial, true);
  assert.deepEqual(failed.bifrost_scanners, scannerPayload(3));
  assert.equal(failed.field_meta.bifrost_scanners.status, 'reused');
  assert.match(failed.warnings.join(' '), /scanner aggregate unavailable.*reused last successful value/);
});

test('durable core freshness includes model TTL and required field health', () => {
  const payload = {
    stale: false,
    nodes: [],
    mimir: {},
    field_meta: {
      nodes: { status: 'cached' },
      mimir: { status: 'reused' }
    }
  };
  assert.equal(isThorNodeCoreSnapshotStale({ payload, stale: false }, ['nodes']), false);
  assert.equal(isThorNodeCoreSnapshotStale({ payload, stale: false }, ['mimir']), true);
  assert.equal(isThorNodeCoreSnapshotStale({ payload, stale: true }, ['nodes']), true);
});


test('lagging THORNode fallback cannot replace current state or renew its freshness', async () => {
  const first = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async path => path === '/thorchain/lastblock' ? [{ chain: 'BTC', thorchain: 27957812 }] : payloadFor(path),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({}),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });
  const lagging = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 300001),
    previousSnapshot: first,
    fetchThorchain: async path => path === '/thorchain/lastblock' ? [{ chain: 'BTC', thorchain: 27943798 }] : path === '/thorchain/mimir' ? { HALTTRADING: 1 } : payloadFor(path),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({}),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });
  assert.equal(lagging.stale, true);
  assert.deepEqual(lagging.lastblock, first.lastblock);
  assert.deepEqual(lagging.mimir, first.mimir, 'other state from the lagging node is also untrustworthy');
  assert.equal(lagging.field_meta.lastblock.fetched_at, first.field_meta.lastblock.fetched_at);
});

test('durable chain head rejects a lagging source even when the previous snapshot was already behind', async () => {
  const sourceHeight = 27943798;
  const fetchThorchain = async path => path === '/thorchain/lastblock'
    ? [{ chain: 'BTC', thorchain: sourceHeight }]
    : payloadFor(path);
  const dependencies = {
    fetchThorchain,
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({}),
    fetchBifrostScannerInfo: async () => scannerPayload()
  };
  const previous = await buildThorNodeCoreSnapshot({ now: () => START, ...dependencies });
  const rejected = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 15001),
    previousSnapshot: previous,
    loadLatestChainHead: async () => ({ height: 27957812 }),
    ...dependencies
  });
  assert.equal(rejected.stale, true);
  assert.match(rejected.errors.lastblock, /behind the known chain head/);
  assert.equal(rejected.field_meta.mimir.status, 'reused');
  assert.equal(rejected.field_meta.mimir.fetched_at, previous.field_meta.mimir.fetched_at);
});

test('same-height responses remain valid during a real chain stall', async () => {
  const dependencies = {
    fetchThorchain: async path => payloadFor(path),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({}),
    fetchBifrostScannerInfo: async () => scannerPayload(),
    loadLatestChainHead: async () => ({ height: 27957812, time: START.toISOString() })
  };
  const previous = await buildThorNodeCoreSnapshot({ now: () => START, ...dependencies });
  const current = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 3600000),
    previousSnapshot: previous,
    ...dependencies
  });
  assert.equal(current.stale, false);
  assert.equal(current.field_meta.lastblock.status, 'fresh');
});

test('current THORNode source is selected before reading other state and pins subsequent requests', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const laggingBase = 'https://lagging.example';
  const currentBase = 'https://current.example';
  globalThis.fetch = async (url) => {
    const request = new URL(url);
    calls.push({ base: request.origin, path: request.pathname });
    const value = request.pathname === '/thorchain/lastblock'
      ? [{ chain: 'BTC', thorchain: request.origin === laggingBase ? 27943798 : 27957812 }]
      : payloadFor(`${request.pathname}${request.search}`);
    return new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const current = await buildThorNodeCoreSnapshot({
      now: () => START,
      thornodeBases: [laggingBase, currentBase],
      sharedCooldown: false,
      loadLatestChainHead: async () => ({ height: 27957812 }),
      fetchMidgardChurns: async () => [],
      fetchMidgardNetwork: async () => ({}),
      fetchBifrostScannerInfo: async () => scannerPayload()
    });
    assert.equal(current.stale, false);
    assert.equal(current.lastblock[0].thorchain, 27957812);
    assert.deepEqual(calls.filter(call => call.base === laggingBase), [
      { base: laggingBase, path: '/thorchain/lastblock' }
    ]);
    assert.ok(calls.some(call => call.base === currentBase && call.path === '/thorchain/mimir'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('field failures on the verified source cannot fall back to an unverified source', async () => {
  const dependencies = {
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({}),
    fetchBifrostScannerInfo: async () => scannerPayload()
  };
  const previous = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async path => payloadFor(path),
    ...dependencies
  });
  const originalFetch = globalThis.fetch;
  const primaryBase = 'https://current.example';
  const fallbackBase = 'https://lagging.example';
  const calls = [];
  globalThis.fetch = async (url) => {
    const request = new URL(url);
    calls.push(request.origin);
    if (request.pathname === '/thorchain/mimir') return new Response('unavailable', { status: 503 });
    return new Response(JSON.stringify(payloadFor(`${request.pathname}${request.search}`)), {
      headers: { 'Content-Type': 'application/json' }
    });
  };
  try {
    const current = await buildThorNodeCoreSnapshot({
      now: () => new Date(START.getTime() + 600_001),
      previousSnapshot: previous,
      thornodeBases: [primaryBase, fallbackBase],
      sharedCooldown: false,
      ...dependencies
    });
    assert.equal(current.field_meta.mimir.status, 'reused');
    assert.equal(current.field_meta.mimir.fetched_at, previous.field_meta.mimir.fetched_at);
    assert.deepEqual(current.mimir, previous.mimir);
    assert.ok(calls.length > 1);
    assert.ok(calls.every(base => base === primaryBase));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('normal RPC head advances preserve field cadences and allow two blocks of REST skew', async () => {
  const dependencies = {
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({}),
    fetchBifrostScannerInfo: async () => scannerPayload()
  };
  const previous = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async path => payloadFor(path),
    ...dependencies
  });
  const calls = [];
  const current = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 60_001),
    previousSnapshot: previous,
    loadLatestChainHead: async () => ({ height: 27957815 }),
    fetchThorchain: async path => {
      calls.push(path);
      return path === '/thorchain/lastblock'
        ? [{ chain: 'BTC', thorchain: 27957813 }]
        : payloadFor(path);
    },
    ...dependencies
  });
  assert.equal(current.stale, false);
  assert.deepEqual(calls, ['/thorchain/lastblock', '/thorchain/inbound_addresses']);
  assert.equal(current.field_meta.mimir.status, 'cached');
});

test('schema upgrade refreshes all previously unverified THORNode state immediately', async () => {
  const dependencies = {
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({}),
    fetchBifrostScannerInfo: async () => scannerPayload()
  };
  const previous = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async path => payloadFor(path),
    ...dependencies
  });
  previous.schema_version = 3;
  previous.mimir = { HALTTRADING: 1 };
  const calls = [];
  const current = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 1),
    previousSnapshot: previous,
    fetchThorchain: async path => {
      calls.push(path);
      return payloadFor(path);
    },
    ...dependencies
  });
  assert.equal(current.stale, false);
  assert.equal(current.mimir.HALTTRADING, 0);
  assert.equal(current.field_meta.constants.status, 'fresh');
  assert.equal(calls.length, THORNODE_CORE_FIELDS.filter(field => field.provider === 'thornode').length);
});

test('midgard_network and churns use a 60m baseline and fast-refresh on churn signals', async () => {
  let networkCalls = 0;
  let churnCalls = 0;
  let thorHeight = 100_000;
  let migrating = false;
  let churnInterval = 43_200;
  let activeStatusSince = 90_000;
  let haltChurning = 0;
  const fetchThorchain = async (path) => {
    if (path === '/thorchain/lastblock') return [{ chain: 'BTC', thorchain: thorHeight }];
    if (path === '/thorchain/network') return { rune_price_in_tor: '100000000', vaults_migrating: migrating };
    if (path === '/thorchain/mimir') return { HALTTRADING: 0, CHURNINTERVAL: churnInterval, HALTCHURNING: haltChurning };
    if (path === '/thorchain/nodes') return [{ status: 'Active', status_since: activeStatusSince }];
    return payloadFor(path);
  };
  const providers = {
    fetchThorchain,
    fetchMidgardNetwork: async () => {
      networkCalls += 1;
      return { nextChurnHeight: '133200' };
    },
    fetchMidgardChurns: async () => {
      churnCalls += 1;
      return [{ height: '90000', date: '1700000000000000000' }];
    },
    fetchBifrostScannerInfo: async () => scannerPayload()
  };

  const initial = await buildThorNodeCoreSnapshot({ now: () => START, ...providers });
  assert.equal(networkCalls, 1);
  assert.equal(churnCalls, 1);

  // At +30 minutes in quiet steady state, neither Midgard field refreshes.
  const quiet = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 30 * 60_000),
    previousSnapshot: initial,
    ...providers
  });
  assert.equal(networkCalls, 1);
  assert.equal(churnCalls, 1);
  assert.equal(quiet.field_meta.midgard_network.status, 'cached');
  assert.equal(quiet.field_meta.churns.status, 'cached');

  // At +60 minutes, baseline cadence triggers both.
  const hourly = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 60 * 60_000),
    previousSnapshot: quiet,
    ...providers
  });
  assert.equal(networkCalls, 2);
  assert.equal(churnCalls, 2);

  // Event trigger 1: vaults_migrating=true triggers fast refresh after 2 minutes.
  migrating = true;
  const withMigration = { ...hourly, network: { ...hourly.network, vaults_migrating: true } };
  const duringChurn = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 62 * 60_000),
    previousSnapshot: withMigration,
    ...providers
  });
  assert.equal(networkCalls, 3);
  assert.equal(churnCalls, 3);

  // Event trigger 2: migration flips true -> false refreshes once more after 2 minutes, then returns to 60m.
  migrating = false;
  const afterFlip = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 64 * 60_000),
    previousSnapshot: { ...duringChurn, network: { ...duringChurn.network, vaults_migrating: false } },
    ...providers
  });
  assert.equal(networkCalls, 4);
  assert.equal(churnCalls, 4);

  const settled = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 66 * 60_000),
    previousSnapshot: afterFlip,
    ...providers
  });
  assert.equal(networkCalls, 4);
  assert.equal(churnCalls, 4);

  // Event trigger 3: CHURNINTERVAL Mimir change triggers fast refresh.
  churnInterval = 50_000;
  const afterMimir = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 68 * 60_000),
    previousSnapshot: { ...settled, mimir: { ...settled.mimir, CHURNINTERVAL: 50_000 } },
    ...providers
  });
  assert.equal(networkCalls, 5);
  assert.equal(churnCalls, 5);

  // Event trigger 4: height >= nextChurnHeight triggers fast refresh unless HALTCHURNING pauses churns.
  thorHeight = 133_205;
  haltChurning = 1;
  const pausedOverdue = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 70 * 60_000),
    previousSnapshot: { ...afterMimir, mimir: { ...afterMimir.mimir, HALTCHURNING: 1 } },
    ...providers
  });
  assert.equal(networkCalls, 5);
  assert.equal(churnCalls, 5);

  haltChurning = 0;
  const unpausedOverdue = await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 72 * 60_000),
    previousSnapshot: { ...pausedOverdue, mimir: { ...pausedOverdue.mimir, HALTCHURNING: 0 } },
    ...providers
  });
  assert.equal(networkCalls, 6);
  assert.equal(churnCalls, 6);

  // Event trigger 5: active node status_since advancing beyond latest churn height triggers fast refresh.
  thorHeight = 100_000;
  activeStatusSince = 95_000;
  await buildThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 74 * 60_000),
    previousSnapshot: { ...unpausedOverdue, nodes: [{ status: 'Active', status_since: 95_000 }] },
    ...providers
  });
  assert.equal(networkCalls, 7);
  assert.equal(churnCalls, 7);
});

test('H7: core snapshot configures Liquify-first providerMode fallback while preserving baseline cadences', async () => {
  const seenModes = [];
  await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async (path, options = {}) => {
      seenModes.push({ path, providerMode: options.providerMode });
      return payloadFor(path);
    },
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });

  assert.ok(seenModes.length > 0);
  for (const call of seenModes) {
    assert.equal(call.providerMode, 'fallback', `expected fallback mode for ${call.path}`);
  }
  const byKey = new Map(THORNODE_CORE_FIELDS.map((field) => [field.key, field.cadenceMs]));
  assert.equal(byKey.get('lastblock'), 60_000);
  assert.equal(byKey.get('mimir'), 600_000);
  assert.equal(byKey.get('node_mimirs'), 600_000);
  assert.equal(byKey.get('rune_supply'), 300_000);
  assert.equal(byKey.get('inbound_addresses'), 60_000);
  assert.equal(byKey.get('pools'), 120_000);
  assert.equal(byKey.get('network'), 120_000);
  assert.equal(byKey.get('nodes'), 300_000);
  assert.equal(byKey.get('brune_nodes'), 21_600_000);
  assert.equal(byKey.get('upgrade_proposals'), 1_800_000);
  assert.equal(byKey.get('constants'), 1_800_000);
  assert.equal(byKey.get('version'), 1_800_000);
});

test('B4/H7: refreshThorNodeCoreFields fetches ONLY requested THORNode fields, bypasses overdue Midgard/scanners, reports per-field status, and notifies post-commit', async () => {
  const initial = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async (path) => payloadFor(path),
    fetchMidgardChurns: async () => [{ height: '100' }],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });
  // Mark an unrelated field as reused so we verify targeted refreshes do not falsely heal it.
  initial.field_meta.oracle_prices = { ...initial.field_meta.oracle_prices, status: 'reused', error: 'prior error' };
  initial.errors.oracle_prices = 'prior error';

  const events = [];
  const thorCalls = [];
  let publishedPayload = null;
  let midgardOrScannerCalls = 0;

  const result = await refreshThorNodeCoreFields({
    // Overdue by 2 hours — regular buildThorNodeCoreSnapshot would trigger Midgard + scanners + all fields!
    now: () => new Date(START.getTime() + 2 * 3_600_000),
    forceFields: ['mimir', 'node_mimirs', 'midgard_network', 'churns', 'bifrost_scanners'],
    minimumHeight: 27957900,
    lockRunner: async (_lockKey, callback) => {
      events.push('lock:acquire');
      const out = await callback({ query: async () => ({ rows: [] }) });
      events.push('lock:release');
      return out;
    },
    getReadModel: async () => ({ payload: initial }),
    fetchThorchain: async (path, options = {}) => {
      thorCalls.push({ path, providerMode: options.providerMode });
      if (path === '/thorchain/lastblock') return [{ chain: 'BTC', thorchain: 27957905 }];
      if (path === '/thorchain/mimir') return { HALTTRADING: 0, ADR030: 1 };
      if (path === '/thorchain/mimir/nodes_all') throw new Error('503 upstream busy');
      throw new Error(`Unexpected THORNode path fetched: ${path}`);
    },
    fetchMidgardChurns: async () => {
      midgardOrScannerCalls += 1;
      throw new Error('Midgard churns must never run in targeted refresh');
    },
    fetchMidgardNetwork: async () => {
      midgardOrScannerCalls += 1;
      throw new Error('Midgard network must never run in targeted refresh');
    },
    fetchBifrostScannerInfo: async () => {
      midgardOrScannerCalls += 1;
      throw new Error('Bifrost scanners must never run in targeted refresh');
    },
    publish: async ({ build }) => {
      const built = await build();
      publishedPayload = built.payload;
      events.push('publish:commit');
      return {
        ok: true,
        runId: 'run-42',
        model: {
          key: 'thornode-core:v1',
          payload: built.payload,
          generatedAt: built.generatedAt,
          publishedAt: built.generatedAt,
          runId: 'run-42'
        }
      };
    },
    notifyModelReady: async (_client, notification) => {
      events.push(`notify:${notification.model}:${notification.revision}`);
      assert.equal(notification.model, 'thornode-core:v1');
      assert.equal(notification.height, 27957905);
      assert.deepEqual(notification.meta, {
        refreshedFields: ['lastblock', 'mimir'],
        observedSourceHeight: 27957905
      });
      return { ok: true, notified: true };
    }
  });

  assert.equal(midgardOrScannerCalls, 0);
  assert.deepEqual(thorCalls.map((c) => c.path), [
    '/thorchain/lastblock',
    '/thorchain/mimir',
    '/thorchain/mimir/nodes_all'
  ]);
  assert.ok(thorCalls.every((c) => c.providerMode === 'fallback'));
  assert.equal(result.ok, true);
  assert.equal(result.skipped, false);
  assert.equal(result.committed, true);
  assert.equal(result.height, 27957905);
  assert.equal(result.observedSourceHeight, 27957905);
  assert.deepEqual(result.refreshedFields, ['lastblock', 'mimir']);
  assert.deepEqual(result.reusedFields, ['node_mimirs']);
  assert.deepEqual(result.failedFields, ['node_mimirs']);
  assert.match(result.revision, /#27957905#run-42$/);
  // Notification strictly post-commit AND after advisory lock release!
  assert.deepEqual(events.slice(0, 4), [
    'lock:acquire',
    'publish:commit',
    'lock:release',
    `notify:thornode-core:v1:${result.revision}`
  ]);
  // Unrelated fields preserved with original status (reused stays reused, never falsely healed).
  assert.equal(publishedPayload.field_meta.oracle_prices.status, 'reused');
  assert.deepEqual(publishedPayload.midgard_network, initial.midgard_network);
  assert.deepEqual(publishedPayload.churns, initial.churns);
});

test('B4: refreshThorNodeCoreFields rejects lagging provider below minimumHeight and returns skipped on lock contention without notifying', async () => {
  const initial = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async (path) => payloadFor(path),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({}),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });

  let publishCalls = 0;
  let notifyCalls = 0;
  const lagging = await refreshThorNodeCoreFields({
    now: () => new Date(START.getTime() + 5_000),
    forceFields: ['mimir', 'node_mimirs'],
    minimumHeight: 27958000,
    lockRunner: async (_lockKey, callback) => callback({ query: async () => ({ rows: [] }) }),
    getReadModel: async () => ({ payload: initial }),
    fetchThorchain: async (path) => {
      if (path === '/thorchain/lastblock') return [{ chain: 'BTC', thorchain: 27957999 }];
      return payloadFor(path);
    },
    publish: async () => {
      publishCalls += 1;
      return { ok: true };
    },
    notifyModelReady: async () => {
      notifyCalls += 1;
      return { ok: true };
    }
  });
  assert.equal(lagging.ok, false);
  assert.equal(lagging.committed, false);
  assert.equal(lagging.reason, 'source_unavailable');
  assert.deepEqual(lagging.refreshedFields, []);
  assert.deepEqual(lagging.failedFields, ['lastblock', 'mimir', 'node_mimirs']);
  assert.equal(publishCalls, 0);
  assert.equal(notifyCalls, 0);

  const lockSkipped = await refreshThorNodeCoreFields({
    forceFields: ['mimir'],
    minimumHeight: 27958000,
    lockRunner: async () => ({ ok: true, skipped: true, reason: 'lock_not_acquired' }),
    notifyModelReady: async () => {
      notifyCalls += 1;
      return { ok: true };
    }
  });
  assert.equal(lockSkipped.ok, true);
  assert.equal(lockSkipped.skipped, true);
  assert.equal(lockSkipped.committed, false);
  assert.equal(lockSkipped.reason, 'lock_not_acquired');
  assert.deepEqual(lockSkipped.refreshedFields, []);
  assert.equal(notifyCalls, 0);

  // Direct targeted builder check on non-allowed fields returns empty safely.
  const ignored = await buildTargetedThorNodeCoreSnapshot({
    forceFields: ['midgard_network', 'churns'],
    previousSnapshot: initial
  });
  assert.equal(ignored.payload, null);
  assert.deepEqual(ignored.refreshedFields, []);
});

test('failed optional fields like brune_nodes back off for their cadence instead of retrying every 15s tick', async () => {
  const providers = {
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => scannerPayload()
  };
  const firstCalls = [];
  const first = await buildThorNodeCoreSnapshot({
    ...providers,
    now: () => START,
    fetchThorchain: async (path) => {
      firstCalls.push(path);
      if (path === BRUNE_STATE_QUERY_PATH) {
        throw new Error('Request failed (500): out of gas in location: wasm contract');
      }
      return payloadFor(path);
    }
  });
  assert.equal(first.field_meta.brune_nodes.status, 'error');
  assert.equal(first.stale, false);

  // 15 seconds later: nothing is due, and brune_nodes must stay in 15m error
  // backoff so neither brune_nodes nor /thorchain/lastblock is called.
  const tick15sCalls = [];
  const tick15s = await buildThorNodeCoreSnapshot({
    ...providers,
    previousSnapshot: first,
    now: () => new Date(START.getTime() + 15_000),
    fetchThorchain: async (path) => {
      tick15sCalls.push(path);
      return payloadFor(path);
    }
  });
  assert.deepEqual(tick15sCalls, []);
  assert.equal(tick15s.field_meta.brune_nodes.status, 'error');

  // 61 seconds later: only lastblock and inbound_addresses refresh; brune_nodes stays backed off.
  const tick61sCalls = [];
  const tick61s = await buildThorNodeCoreSnapshot({
    ...providers,
    previousSnapshot: tick15s,
    now: () => new Date(START.getTime() + 61_000),
    fetchThorchain: async (path) => {
      tick61sCalls.push(path);
      return payloadFor(path);
    }
  });
  assert.deepEqual(tick61sCalls, ['/thorchain/lastblock', '/thorchain/inbound_addresses']);

  // After 15 minutes (900_001ms): brune_nodes backoff expires and it retries cleanly.
  const tick15mCalls = [];
  const tick15m = await buildThorNodeCoreSnapshot({
    ...providers,
    previousSnapshot: tick61s,
    now: () => new Date(START.getTime() + 900_001),
    fetchThorchain: async (path) => {
      tick15mCalls.push(path);
      return payloadFor(path);
    }
  });
  assert.equal(tick15mCalls.includes(BRUNE_STATE_QUERY_PATH), true);
  assert.equal(tick15m.field_meta.brune_nodes.status, 'fresh');

  // By contrast, node_mimirs (required by node-votes-summary) does NOT sit in
  // 10m error backoff after a transient 429 and retries on the next cycle.
  const mimirFailed = await buildThorNodeCoreSnapshot({
    ...providers,
    previousSnapshot: tick15m,
    now: () => new Date(START.getTime() + 900_001 + 600_001),
    fetchThorchain: async (path) => {
      if (path === '/thorchain/mimir/nodes_all') {
        throw Object.assign(new Error('Request failed (429) for /thorchain/mimir/nodes_all'), { status: 429 });
      }
      return payloadFor(path);
    }
  });
  assert.equal(mimirFailed.field_meta.node_mimirs.status, 'reused');

  const recoveryCalls = [];
  const recovered = await buildThorNodeCoreSnapshot({
    ...providers,
    previousSnapshot: mimirFailed,
    now: () => new Date(START.getTime() + 900_001 + 600_001 + 60_001),
    fetchThorchain: async (path) => {
      recoveryCalls.push(path);
      return payloadFor(path);
    }
  });
  assert.equal(recoveryCalls.includes('/thorchain/mimir/nodes_all'), true);
  assert.equal(recovered.field_meta.node_mimirs.status, 'fresh');
});

test('isThorNodeCoreFieldUsable reuses valid recent fields even when outer snapshot is stale', () => {
  const nowMs = Date.parse('2026-07-27T12:05:00.000Z');
  const staleEnvelope = {
    stale: true,
    payload: {
      stale: true,
      upgrade_proposals: [{ name: '3.23.0' }],
      nodes: [{ node_address: 'thor1a', status: 'Active' }],
      field_meta: {
        upgrade_proposals: { status: 'cached', fetched_at: '2026-07-27T11:50:00.000Z' },
        nodes: { status: 'reused', fetched_at: '2026-07-27T12:01:00.000Z' }
      }
    }
  };
  assert.equal(isThorNodeCoreFieldUsable(staleEnvelope, 'upgrade_proposals', { nowMs }), true);
  assert.equal(isThorNodeCoreFieldUsable(staleEnvelope, 'nodes', { nowMs }), true);

  // Exceeding 2x cadence / 10m floor marks the field unusable so callers fall back.
  assert.equal(
    isThorNodeCoreFieldUsable(staleEnvelope, 'nodes', { nowMs: Date.parse('2026-07-27T12:20:00.000Z') }),
    false
  );
  // Explicit error status is never reusable.
  const errored = {
    stale: false,
    payload: {
      stale: false,
      upgrade_proposals: [],
      field_meta: { upgrade_proposals: { status: 'error', fetched_at: '2026-07-27T12:04:00.000Z' } }
    }
  };
  assert.equal(isThorNodeCoreFieldUsable(errored, 'upgrade_proposals', { nowMs }), false);
});

test('buildThorNodeCoreSnapshot reconciles cached mimir immediately when fresh inbound_addresses disagrees', async () => {
  const providers = {
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({ nextChurnHeight: '123456' }),
    fetchBifrostScannerInfo: async () => scannerPayload()
  };

  let inboundState = [{ chain: 'BTC', halted: false, global_trading_paused: false, chain_trading_paused: false, chain_lp_actions_paused: false }];
  let mimirState = { HALTTRADING: 0, HALTBTCTRADING: 0 };

  const initial = await buildThorNodeCoreSnapshot({
    ...providers,
    now: () => START,
    fetchThorchain: async (path) => {
      if (path === '/thorchain/inbound_addresses') return inboundState;
      if (path === '/thorchain/mimir') return mimirState;
      return payloadFor(path);
    }
  });
  assert.equal(hasInboundMimirHaltDisagreement(initial.inbound_addresses, initial.mimir, 27957812), false);

  // 60s later: inbound_addresses refreshes and reports BTC trading paused, while
  // cached mimir (10m cadence) still says HALTBTCTRADING=0 -> reconcile mimir immediately.
  inboundState = [{ chain: 'BTC', halted: true, global_trading_paused: false, chain_trading_paused: true, chain_lp_actions_paused: false }];
  mimirState = { HALTTRADING: 0, HALTBTCTRADING: 1 };

  const reconcileCalls = [];
  const reconciled = await buildThorNodeCoreSnapshot({
    ...providers,
    previousSnapshot: initial,
    now: () => new Date(START.getTime() + 60_001),
    fetchThorchain: async (path) => {
      reconcileCalls.push(path);
      if (path === '/thorchain/inbound_addresses') return inboundState;
      if (path === '/thorchain/mimir') return mimirState;
      return payloadFor(path);
    }
  });
  assert.equal(reconcileCalls.includes('/thorchain/inbound_addresses'), true);
  assert.equal(reconcileCalls.includes('/thorchain/mimir'), true);
  assert.equal(reconciled.mimir.HALTBTCTRADING, 1);
  assert.equal(reconciled.field_meta.mimir.status, 'fresh');
  assert.equal(reconciled.field_meta.mimir.refresh_reason, 'inbound_halt_disagreement');

  // If mimir was fetched less than MIMIR_DISAGREEMENT_COOLDOWN_MS ago, do not thrash.
  const recentMismatch = {
    ...reconciled,
    mimir: { HALTTRADING: 0, HALTBTCTRADING: 0 },
    field_meta: {
      ...reconciled.field_meta,
      inbound_addresses: { ...reconciled.field_meta.inbound_addresses, fetched_at: START.toISOString() },
      mimir: { ...reconciled.field_meta.mimir, fetched_at: new Date(START.getTime() + 60_001).toISOString() }
    }
  };
  const cooledCalls = [];
  await buildThorNodeCoreSnapshot({
    ...providers,
    previousSnapshot: recentMismatch,
    now: () => new Date(START.getTime() + 60_001 + Math.floor(MIMIR_DISAGREEMENT_COOLDOWN_MS / 2)),
    fetchThorchain: async (path) => {
      cooledCalls.push(path);
      if (path === '/thorchain/inbound_addresses') return inboundState;
      if (path === '/thorchain/mimir') return mimirState;
      return payloadFor(path);
    }
  });
  assert.equal(cooledCalls.includes('/thorchain/inbound_addresses'), true);
  assert.equal(cooledCalls.includes('/thorchain/mimir'), false);
});

test('buildTargetedThorNodeCoreSnapshot reports changedMimirKeys cleanly', async () => {
  assert.deepEqual(
    diffMimirKeys({ HALTSIGNINGBTC: 0, HALTBTCTRADING: 1 }, { haltsigningbtc: 1, HALTBTCTRADING: 1 }),
    ['HALTSIGNINGBTC']
  );
  assert.deepEqual(
    diffMimirKeys({ HALTSIGNINGBTC: 0 }, { HALTSIGNINGBTC: 0 }),
    []
  );

  const previous = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async (path) => (
      path === '/thorchain/mimir' ? { HALTSIGNINGBTC: 0, HALTTRADING: 0 } : payloadFor(path)
    ),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({}),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });

  const lagged = await buildTargetedThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 2_000),
    previousSnapshot: previous,
    forceFields: ['mimir'],
    minimumHeight: 27957812,
    fetchThorchain: async (path) => (
      path === '/thorchain/mimir' ? { HALTSIGNINGBTC: 0, HALTTRADING: 0 } : payloadFor(path)
    )
  });
  assert.deepEqual(lagged.changedMimirKeys, []);

  const updated = await buildTargetedThorNodeCoreSnapshot({
    now: () => new Date(START.getTime() + 14_000),
    previousSnapshot: lagged.payload,
    forceFields: ['mimir'],
    minimumHeight: 27957813,
    fetchThorchain: async (path) => {
      if (path === '/thorchain/lastblock') return [{ chain: 'BTC', thorchain: 27957813 }];
      if (path === '/thorchain/mimir') return { HALTSIGNINGBTC: 1, HALTTRADING: 0 };
      return payloadFor(path);
    }
  });
  assert.deepEqual(updated.changedMimirKeys, ['HALTSIGNINGBTC']);
  assert.deepEqual(updated.mimir, { HALTSIGNINGBTC: 1, HALTTRADING: 0 });
});

test('targeted mimir and node_mimirs refresh rejects edge-cached primary behind minimumHeight, falls back to height-verified secondary without tripping cooldown, and guards unverified fallbacks', async () => {
  assert.equal(extractCosmosBlockHeight({ headers: new Headers({ 'Grpc-Metadata-X-Cosmos-Block-Height': '29124579' }) }), 29124579);
  assert.equal(extractCosmosBlockHeight({ headers: { 'grpc-metadata-x-cosmos-block-height': '29124578' } }), 29124578);
  assert.equal(extractCosmosBlockHeight({ headers: new Headers() }), 0);

  const previous = await buildThorNodeCoreSnapshot({
    now: () => START,
    fetchThorchain: async (path) => (
      path === '/thorchain/mimir' ? { HALTSIGNINGBTC: 1, HALTTRADING: 0 } : payloadFor(path)
    ),
    fetchMidgardChurns: async () => [],
    fetchMidgardNetwork: async () => ({}),
    fetchBifrostScannerInfo: async () => scannerPayload()
  });

  const originalFetch = globalThis.fetch;
  const primaryBase = 'https://edge-cached-primary.example';
  const fallbackBase = 'https://dynamic-fallback.example';
  const calls = [];
  const breakerQueries = [];
  const fakeCooldownClient = {
    query: async (sql, params) => {
      breakerQueries.push({ sql: String(sql), params });
      return { rows: [] };
    }
  };

  // 1. Primary /lastblock is current (29124579), but primary /mimir and /mimir/nodes_all
  // are edge-cached behind minimumHeight (29124578). Secondary proves height >= 29124578.
  globalThis.fetch = async (url) => {
    const request = new URL(url);
    calls.push({ base: request.origin, path: request.pathname });
    if (request.pathname === '/thorchain/lastblock') {
      return new Response(JSON.stringify([{ chain: 'BTC', thorchain: 29124579 }]), {
        headers: {
          'Content-Type': 'application/json',
          'Grpc-Metadata-X-Cosmos-Block-Height': '29124579'
        }
      });
    }
    if (request.pathname === '/thorchain/mimir') {
      const fromPrimary = request.origin === primaryBase;
      return new Response(JSON.stringify({ HALTSIGNINGBTC: fromPrimary ? 1 : 0, HALTTRADING: 0 }), {
        headers: {
          'Content-Type': 'application/json',
          'Grpc-Metadata-X-Cosmos-Block-Height': fromPrimary ? '29124570' : '29124579'
        }
      });
    }
    if (request.pathname === '/thorchain/mimir/nodes_all') {
      const fromPrimary = request.origin === primaryBase;
      return new Response(JSON.stringify({ mimirs: fromPrimary ? [] : [{ key: 'HALTSIGNINGBTC', value: 0, signer: 'thor1a' }] }), {
        headers: {
          'Content-Type': 'application/json',
          'Grpc-Metadata-X-Cosmos-Block-Height': fromPrimary ? '29124565' : '29124579'
        }
      });
    }
    return new Response(JSON.stringify(payloadFor(`${request.pathname}${request.search}`)), {
      headers: {
        'Content-Type': 'application/json',
        'Grpc-Metadata-X-Cosmos-Block-Height': '29124579'
      }
    });
  };

  try {
    const refreshed = await buildTargetedThorNodeCoreSnapshot({
      now: () => new Date(START.getTime() + 5_000),
      previousSnapshot: previous,
      forceFields: ['mimir', 'node_mimirs'],
      minimumHeight: 29124578,
      thornodeBases: [primaryBase, fallbackBase],
      client: fakeCooldownClient,
      sharedCooldown: true
    });

    assert.deepEqual(refreshed.refreshedFields.sort(), ['lastblock', 'mimir', 'node_mimirs']);
    assert.deepEqual(refreshed.staleRejectedFields, []);
    assert.equal(refreshed.mimir.HALTSIGNINGBTC, 0);
    assert.deepEqual(refreshed.changedMimirKeys, ['HALTSIGNINGBTC']);
    assert.equal(refreshed.payload.field_meta.mimir.response_height, 29124579);
    assert.equal(refreshed.payload.field_meta.node_mimirs.response_height, 29124579);
    assert.equal(refreshed.payload.node_mimirs.mimirs.length, 1);
    assert.ok(calls.some((call) => call.base === primaryBase && call.path === '/thorchain/mimir'));
    assert.ok(calls.some((call) => call.base === fallbackBase && call.path === '/thorchain/mimir'));
    assert.equal(
      breakerQueries.some((entry) => /insert into provider_circuit_breakers/i.test(entry.sql)),
      false,
      'stale-height edge cache rejection must not record a cooldown breaker failure'
    );

    // 2. Fallback missing grpc-metadata-x-cosmos-block-height is rejected (never accepts unverified fallback).
    calls.length = 0;
    globalThis.fetch = async (url) => {
      const request = new URL(url);
      calls.push({ base: request.origin, path: request.pathname });
      if (request.pathname === '/thorchain/lastblock') {
        return new Response(JSON.stringify([{ chain: 'BTC', thorchain: 29124585 }]), {
          headers: { 'Content-Type': 'application/json', 'Grpc-Metadata-X-Cosmos-Block-Height': '29124585' }
        });
      }
      if (request.pathname === '/thorchain/mimir') {
        const fromPrimary = request.origin === primaryBase;
        return new Response(JSON.stringify({ HALTSIGNINGBTC: 99, HALTTRADING: 0 }), {
          headers: fromPrimary
            ? { 'Content-Type': 'application/json', 'Grpc-Metadata-X-Cosmos-Block-Height': '29124580' }
            : { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify(payloadFor(`${request.pathname}${request.search}`)), {
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const unverifiedFallback = await buildTargetedThorNodeCoreSnapshot({
      now: () => new Date(START.getTime() + 10_000),
      previousSnapshot: refreshed.payload,
      forceFields: ['mimir'],
      minimumHeight: 29124585,
      thornodeBases: [primaryBase, fallbackBase],
      sharedCooldown: false
    });
    assert.deepEqual(unverifiedFallback.refreshedFields, ['lastblock']);
    assert.deepEqual(unverifiedFallback.failedFields, ['mimir']);
    assert.deepEqual(unverifiedFallback.staleRejectedFields, ['mimir']);
    assert.equal(unverifiedFallback.payload.mimir.HALTSIGNINGBTC, 0, 'must preserve prior mimir instead of accepting unverified fallback');

    // 3. HTTP 503 on the verified primary still stops without falling back to the secondary.
    calls.length = 0;
    globalThis.fetch = async (url) => {
      const request = new URL(url);
      calls.push({ base: request.origin, path: request.pathname });
      if (request.pathname === '/thorchain/lastblock') {
        return new Response(JSON.stringify([{ chain: 'BTC', thorchain: 29124590 }]), {
          headers: { 'Content-Type': 'application/json', 'Grpc-Metadata-X-Cosmos-Block-Height': '29124590' }
        });
      }
      if (request.pathname === '/thorchain/mimir') {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(JSON.stringify(payloadFor(`${request.pathname}${request.search}`)), {
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const primary503 = await buildTargetedThorNodeCoreSnapshot({
      now: () => new Date(START.getTime() + 15_000),
      previousSnapshot: refreshed.payload,
      forceFields: ['mimir'],
      minimumHeight: 29124590,
      thornodeBases: [primaryBase, fallbackBase],
      sharedCooldown: false
    });
    assert.deepEqual(primary503.failedFields, ['mimir']);
    assert.deepEqual(primary503.staleRejectedFields, []);
    assert.equal(
      calls.some((call) => call.base === fallbackBase && call.path === '/thorchain/mimir'),
      false,
      '503 on verified primary must not fall back to secondary'
    );

    // 4. Scheduled buildThorNodeCoreSnapshot inbound_halt_disagreement reconcile also rejects
    // an edge-cached primary /thorchain/mimir and falls back to the height-verified secondary.
    const disagreementPrevious = {
      ...refreshed.payload,
      mimir: { HALTTRADING: 0, HALTBTCTRADING: 0 },
      inbound_addresses: [{
        chain: 'BTC',
        halted: false,
        global_trading_paused: false,
        chain_trading_paused: false,
        chain_lp_actions_paused: false
      }],
      field_meta: {
        ...refreshed.payload.field_meta,
        lastblock: { ...refreshed.payload.field_meta.lastblock, fetched_at: START.toISOString() },
        inbound_addresses: { ...refreshed.payload.field_meta.inbound_addresses, fetched_at: START.toISOString() },
        mimir: { ...refreshed.payload.field_meta.mimir, status: 'cached', fetched_at: START.toISOString() }
      }
    };
    calls.length = 0;
    globalThis.fetch = async (url) => {
      const request = new URL(url);
      calls.push({ base: request.origin, path: request.pathname });
      if (request.pathname === '/thorchain/lastblock') {
        return new Response(JSON.stringify([{ chain: 'BTC', thorchain: 29124610 }]), {
          headers: { 'Content-Type': 'application/json', 'Grpc-Metadata-X-Cosmos-Block-Height': '29124610' }
        });
      }
      if (request.pathname === '/thorchain/inbound_addresses') {
        return new Response(JSON.stringify([{
          chain: 'BTC',
          halted: true,
          global_trading_paused: false,
          chain_trading_paused: true,
          chain_lp_actions_paused: false
        }]), {
          headers: { 'Content-Type': 'application/json', 'Grpc-Metadata-X-Cosmos-Block-Height': '29124610' }
        });
      }
      if (request.pathname === '/thorchain/mimir') {
        const fromPrimary = request.origin === primaryBase;
        return new Response(JSON.stringify({ HALTTRADING: 0, HALTBTCTRADING: fromPrimary ? 0 : 1 }), {
          headers: {
            'Content-Type': 'application/json',
            'Grpc-Metadata-X-Cosmos-Block-Height': fromPrimary ? '29124605' : '29124610'
          }
        });
      }
      return new Response(JSON.stringify(payloadFor(`${request.pathname}${request.search}`)), {
        headers: { 'Content-Type': 'application/json', 'Grpc-Metadata-X-Cosmos-Block-Height': '29124610' }
      });
    };

    const reconciled = await buildThorNodeCoreSnapshot({
      now: () => new Date(START.getTime() + 60_001),
      previousSnapshot: disagreementPrevious,
      thornodeBases: [primaryBase, fallbackBase],
      sharedCooldown: false,
      fetchMidgardChurns: async () => [],
      fetchMidgardNetwork: async () => ({}),
      fetchBifrostScannerInfo: async () => scannerPayload()
    });
    assert.equal(reconciled.mimir.HALTBTCTRADING, 1);
    assert.equal(reconciled.field_meta.mimir.refresh_reason, 'inbound_halt_disagreement');
    assert.equal(reconciled.field_meta.mimir.response_height, 29124610);
    assert.ok(calls.some((call) => call.base === fallbackBase && call.path === '/thorchain/mimir'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
