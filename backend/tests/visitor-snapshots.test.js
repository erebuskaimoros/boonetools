import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVisitorSnapshot,
  extractDynamicFeeAllowlist,
  refreshVisitorSnapshots
} from '../src/shared/visitor-snapshots.js';
import { handleDynamicFeeHistory } from '../src/handlers/visitor-snapshots.js';

const observedAt = '2026-09-02T10:00:00Z';
const core = { payload: { mimir: {}, lastblock: [{ thorchain: '100' }], pools: [], network: {}, nodes: [], inbound_addresses: [], field_meta: Object.fromEntries(['mimir', 'lastblock', 'pools', 'network', 'nodes', 'inbound_addresses'].map((key) => [key, { status: 'fresh', fetched_at: observedAt }])) } };
function cachedAcquisition() {
  const entries = new Map();
  return async (_client, options) => {
    const key = options.namespace + ':' + options.identity;
    if (!entries.has(key)) entries.set(key, { payload: await options.load({}), observedAt, stale: false });
    return entries.get(key);
  };
}

test('shared vault observations are fetched once and preserve their source age', async () => {
  const calls = [];
  const options = { coreSnapshot: core, acquire: cachedAcquisition(), fetchThorchain: async (path) => { calls.push(path); return []; } };
  const first = await buildVisitorSnapshot('vault', {}, options);
  const second = await buildVisitorSnapshot('vault', {}, options);
  assert.equal(calls.length, 5); assert.equal(first.field_meta.vaults.fetched_at, observedAt);
  assert.deepEqual(second, first);
});

test('dynamic fee snapshots keep sealed and live responses distinct and share thorname detail', async () => {
  const calls = [];
  const ttlsByPath = {};
  const baseAcquire = cachedAcquisition();
  const options = {
    coreSnapshot: core,
    acquire: async (client, cfg) => {
      ttlsByPath[cfg.identity] = cfg.ttlMs;
      return baseAcquire(client, cfg);
    },
    fetchThorchain: async (path) => {
      calls.push(path);
      if (path.endsWith('/dynamic_l1_fees')) return { entries: [{ thorname: 'SS' }, { thorname: 'ss' }] };
      if (path.endsWith('_current')) return { epoch: 10, entries: [] };
      return { entries: [{ epoch: 9 }] };
    }
  };
  const result = await buildVisitorSnapshot('dynamic-fees', {}, options);
  await buildVisitorSnapshot('dynamic-fees', {}, options);
  assert.equal(calls.length, 3); assert.equal(result.currentResponse.epoch, 10);
  assert.equal(result.detailsByThorname.ss.entries[0].epoch, 9);
  assert.equal(ttlsByPath['/thorchain/dynamic_l1_fees'], 60_000);
  assert.equal(ttlsByPath['/thorchain/dynamic_l1_fees_current'], 60_000);
  assert.equal(ttlsByPath['/thorchain/dynamic_l1_fees/ss:epoch:10'], 15 * 60_000);
});

test('cold thorname fanout preserves progress across a bounded provider-call budget', async () => {
  const calls = [];
  const options = { coreSnapshot: core, acquire: cachedAcquisition(), maxRequests: 3, fetchThorchain: async (path) => {
    calls.push(path);
    if (path.endsWith('/dynamic_l1_fees')) return { entries: ['a', 'b', 'c'].map((thorname) => ({ thorname })) };
    if (path.endsWith('_current')) return { epoch: 10, entries: [] };
    return { entries: [] };
  } };
  const first = await buildVisitorSnapshot('dynamic-fees', {}, options);
  assert.equal(calls.length, 3); assert.equal(first.pending_details, 2);
  const second = await buildVisitorSnapshot('dynamic-fees', {}, { ...options, previousSnapshot: first });
  assert.equal(calls.length, 5); assert.equal(second.pending_details, 0);
  assert.deepEqual(Object.keys(second.detailsByThorname), ['a', 'b', 'c']);
});

test('publishing a shared snapshot cannot extend its underlying live observation expiry', async () => {
  const sourceExpiry = Date.now() + 15000; let storedExpiry;
  const client = { query: async (sql, values) => {
    if (sql.includes('select * from visitor_snapshot_requests')) return { rows: [{ kind: 'dynamic-fees', snapshot_key: 'dynamic-fees', params_json: {} }] };
    if (sql.includes('insert into source_observations as current')) {
      storedExpiry = values[5];
      return { rows: [{ namespace: values[0], identity: values[1], payload_json: JSON.parse(values[2]), source: values[3], observed_at: values[4], expires_at: values[5], completed_at: values[6], metadata_json: JSON.parse(values[7]) }] };
    }
    return { rows: [] };
  } };
  await refreshVisitorSnapshots(client, { build: async () => ({ field_meta: { current: { fetched_at: new Date(Date.now() - 15000).toISOString(), expires_at: new Date(sourceExpiry).toISOString() } } }) });
  assert.ok(Date.parse(storedExpiry) <= sourceExpiry);
});

test('vault snapshots share independent balances and preserve their real observation expiry', async () => {
  let collections = 0;
  const expiresAt = '2026-09-02T10:01:30Z';
  const input = [{ pub_key: 'vault', coins: [{ asset: 'BTC.BTC', amount: '100' }] }];
  const options = {
    coreSnapshot: core, acquire: cachedAcquisition(),
    fetchThorchain: async path => path.endsWith('/vaults/asgard') ? input : [],
    collectVaultBalances: async vaults => {
      collections++;
      return { vaults: vaults.map(v => ({ ...v, coins: [{ asset: 'BTC.BTC', amount: '0', thornode_amount: '100', balance_status: 'verified' }] })), routerChecks: [], observed_at: observedAt, expires_at: expiresAt };
    }
  };
  const first = await buildVisitorSnapshot('vault', {}, options);
  const second = await buildVisitorSnapshot('vault', {}, options);
  assert.equal(collections, 1);
  assert.deepEqual(first, second);
  assert.equal(first.vaults[0].coins[0].amount, '0');
  assert.equal(first.field_meta.l1_balances.expires_at, expiresAt);
  assert.equal(input[0].coins[0].amount, '100');
});

test('a cached L1 reading stays paired with the THORNode books read when it was collected', async () => {
  let amount = '100'; let collected = 0;
  const acquire = cachedAcquisition();
  const options = { coreSnapshot: core,
    acquire: async (client, config) => config.namespace === 'vault-l1-balances:v1' ? acquire(client, config)
      : { payload: await config.load(client), observedAt, stale: false },
    fetchThorchain: async path => path.endsWith('/vaults/asgard') ? [{ pub_key: 'vault', coins: [{ asset: 'BTC.BTC', amount }] }] : [],
    collectVaultBalances: async vaults => {
      collected++;
      return { vaults: [{ ...vaults[0], coins: [{ asset: 'BTC.BTC', amount: '80', thornode_amount: vaults[0].coins[0].amount, balance_status: 'verified' }] }], routerChecks: [], observed_at: observedAt, expires_at: '2026-09-02T10:01:30Z' };
    }
  };
  await buildVisitorSnapshot('vault', {}, options);
  // THORNode has since recorded an outbound. Comparing the old L1 reading with
  // the new books would invent a gap, so the pair from collection time is kept.
  amount = '90';
  const updated = await buildVisitorSnapshot('vault', {}, options);
  assert.equal(collected, 1);
  assert.equal(updated.vaults[0].coins[0].thornode_amount, '100');
  assert.equal(updated.vaults[0].coins[0].amount, '80');
});

test('L1 collection reads fresh THORNode books and nets the outbound queue per vault and asset', async () => {
  const paths = []; let vaultReads = 0; let collectedWith = null;
  const options = { coreSnapshot: core, acquire: cachedAcquisition(),
    fetchThorchain: async path => {
      paths.push(path);
      if (path.endsWith('/vaults/asgard')) {
        vaultReads++;
        // The shared vault field is cached for minutes; collection must not reuse it.
        return [{ pub_key: 'vault', coins: [{ asset: 'BTC.BTC', amount: vaultReads === 1 ? '100' : '95' }, { asset: 'ETH.USDT-0X', amount: '500' }] }];
      }
      if (path.endsWith('/queue/outbound')) return [
        { vault_pub_key: 'vault', coin: { asset: 'ETH.USDT-0X', amount: '40' }, max_gas: [{ asset: 'BTC.BTC', amount: '3' }] },
        { vault_pub_key: 'vault', coin: { asset: 'BTC.BTC', amount: '20' }, max_gas: [{ asset: 'BTC.BTC', amount: '3' }] },
        { vault_pub_key: 'other', coin: { asset: 'BTC.BTC', amount: '999' }, max_gas: [{ asset: 'BTC.BTC', amount: '9' }] }
      ];
      return [];
    },
    collectVaultBalances: async vaults => {
      collectedWith = vaults[0].coins[0].amount;
      return { vaults: vaults.map(vault => ({ ...vault, coins: vault.coins.map(coin => ({ asset: coin.asset,
        amount: coin.asset === 'BTC.BTC' ? '70' : '460', thornode_amount: coin.amount, balance_status: 'verified' })) })),
        routerChecks: [], observed_at: observedAt, expires_at: '2026-09-02T10:01:30Z' };
    }
  };
  const snapshot = await buildVisitorSnapshot('vault', {}, options);
  const coin = asset => snapshot.vaults[0].coins.find(item => item.asset === asset);
  assert.equal(collectedWith, '95');
  assert.equal(coin('BTC.BTC').thornode_amount, '95');
  assert.equal(coin('BTC.BTC').amount, '70');
  // Its own 20 out plus the gas ceiling of both of this vault's queued sends.
  assert.equal(coin('BTC.BTC').pending_outbound_amount, '26');
  assert.equal(coin('ETH.USDT-0X').pending_outbound_amount, '40');
  assert.ok(paths.some(path => path.endsWith('/queue/outbound')));
  // The queue is read before the books so a send observed in between is over-, never under-, allowed for.
  assert.ok(paths.findIndex(path => path.endsWith('/queue/outbound')) < paths.lastIndexOf('/thorchain/vaults/asgard'));
});

test('a failed queue or fresh-books read degrades to the cached books with no pending allowance', async () => {
  let vaultReads = 0;
  const options = { coreSnapshot: core, acquire: cachedAcquisition(),
    fetchThorchain: async path => {
      if (path.endsWith('/vaults/asgard')) {
        if (++vaultReads > 1) throw new Error('thornode unavailable');
        return [{ pub_key: 'vault', coins: [{ asset: 'BTC.BTC', amount: '100' }] }];
      }
      if (path.endsWith('/queue/outbound')) throw new Error('thornode unavailable');
      return [];
    },
    collectVaultBalances: async vaults => ({ vaults: vaults.map(vault => ({ ...vault, coins: [{ asset: 'BTC.BTC', amount: '70',
      thornode_amount: vault.coins[0].amount, balance_status: 'verified' }] })), routerChecks: [], observed_at: observedAt, expires_at: '2026-09-02T10:01:30Z' })
  };
  const snapshot = await buildVisitorSnapshot('vault', {}, options);
  assert.equal(snapshot.vaults[0].coins[0].amount, '70');
  assert.equal(snapshot.vaults[0].coins[0].thornode_amount, '100');
  assert.equal(snapshot.vaults[0].coins[0].pending_outbound_amount ?? null, null);
});

test('refreshVisitorSnapshots ignores fast-ticking lastblock and open-day rune_prices expiries', async () => {
  const now = Date.now();
  const storedExpiries = {};
  const client = {
    query: async (sql, values) => {
      if (sql.includes('select * from visitor_snapshot_requests')) {
        return {
          rows: [
            { kind: 'dynamic-fees', snapshot_key: 'dynamic-fees', params_json: {} },
            { kind: 'affiliate-history', snapshot_key: 'affiliate-history:ss:2026-10-20', params_json: { affiliate: 'ss' } }
          ]
        };
      }
      if (sql.includes('insert into source_observations as current')) {
        storedExpiries[values[1]] = Date.parse(values[5]);
        return { rows: [{ namespace: values[0], identity: values[1], payload_json: JSON.parse(values[2]), source: values[3], observed_at: values[4], expires_at: values[5], completed_at: values[6], metadata_json: JSON.parse(values[7]) }] };
      }
      return { rows: [] };
    }
  };

  await refreshVisitorSnapshots(client, {
    build: async (kind) => {
      if (kind === 'dynamic-fees') {
        return {
          field_meta: {
            lastblock: { fetched_at: new Date(now).toISOString(), expires_at: new Date(now + 10_000).toISOString() },
            current: { fetched_at: new Date(now).toISOString(), expires_at: new Date(now + 120_000).toISOString() }
          }
        };
      }
      return {
        field_meta: {
          earnings: { fetched_at: new Date(now).toISOString(), expires_at: new Date(now + 15 * 60_000).toISOString() },
          rune_prices: { fetched_at: new Date(now).toISOString(), expires_at: new Date(now + 60_000).toISOString() }
        }
      };
    }
  });

  assert.ok(
    storedExpiries['dynamic-fees'] >= now + 50_000 && storedExpiries['dynamic-fees'] <= now + 65_000,
    'lastblock 10s expiry must not clamp dynamic-fees 60s snapshot'
  );
  assert.ok(storedExpiries['affiliate-history:ss:2026-10-20'] >= now + 14 * 60_000, 'rune_prices expiry must not clamp affiliate-history snapshot');
});

test('handleDynamicFeeHistory allowlists affiliates against dynamic-fees snapshot before enqueueing', async () => {
  const allowlist = extractDynamicFeeAllowlist({
    mimir: { 'DYNAMICFEE-WHITELIST-SS': 1, L1DynamicFeeEpochBlocks: 14400 },
    lastblock: [{ thorchain: '25000000' }],
    recordsResponse: { entries: [{ thorname: 't', pair: 'THOR.RUNE|BTC.BTC' }] }
  });
  assert.equal(allowlist.affiliates.has('ss'), true);
  assert.equal(allowlist.affiliates.has('t'), true);
  assert.equal(allowlist.pairsByAffiliate.get('t').has('THOR.RUNE|BTC.BTC'), true);

  let readCalls = 0;
  const fakeClient = { query: async () => ({ rows: [] }), release() {} };

  const rejected = await handleDynamicFeeHistory({}, new URL('http://127.0.0.1/dynamic-fee-history?affiliate=unknown'), {
    getClient: async () => fakeClient,
    loadAllowlist: async () => allowlist,
    readSnapshot: async () => { readCalls += 1; return {}; }
  });
  assert.equal(rejected.status, 404);
  assert.equal(readCalls, 0);

  const warming = await handleDynamicFeeHistory({}, new URL('http://127.0.0.1/dynamic-fee-history?affiliate=ss'), {
    getClient: async () => fakeClient,
    loadAllowlist: async () => null,
    readSnapshot: async () => { readCalls += 1; return {}; }
  });
  assert.equal(warming.status, 503);
  assert.equal(readCalls, 0);

  const allowed = await handleDynamicFeeHistory({}, new URL('http://127.0.0.1/dynamic-fee-history?affiliate=SS'), {
    getClient: async () => fakeClient,
    loadAllowlist: async () => allowlist,
    readSnapshot: async () => { readCalls += 1; return { earningsRows: [], stale: false }; }
  });
  assert.equal(allowed.status, 200);
  assert.equal(readCalls, 1);
});
