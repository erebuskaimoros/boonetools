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
  assert.equal(calls.length, 3); assert.equal(first.field_meta.vaults.fetched_at, observedAt);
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

test('cached L1 observations compare against the latest THORNode amounts without duplicating acquisitions', async () => {
  let amount = '100'; let collected = 0;
  const acquire = cachedAcquisition();
  const options = { coreSnapshot: core,
    acquire: async (client, config) => config.namespace === 'vault-l1-balances:v1' ? acquire(client, config)
      : { payload: await config.load(client), observedAt, stale: false },
    fetchThorchain: async path => path.endsWith('/vaults/asgard') ? [{ pub_key: 'vault', coins: [{ asset: 'BTC.BTC', amount }] }] : [],
    collectVaultBalances: async vaults => {
      collected++;
      return { vaults: [{ ...vaults[0], coins: [{ asset: 'BTC.BTC', amount: '80', thornode_amount: amount, balance_status: 'verified' }] }], routerChecks: [], observed_at: observedAt, expires_at: '2026-09-02T10:01:30Z' };
    }
  };
  await buildVisitorSnapshot('vault', {}, options);
  amount = '90';
  const updated = await buildVisitorSnapshot('vault', {}, options);
  assert.equal(collected, 1);
  assert.equal(updated.vaults[0].coins[0].thornode_amount, '90');
  assert.equal(updated.vaults[0].coins[0].amount, '80');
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
