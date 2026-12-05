import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearCoreSnapshotCache,
  invalidateCoreSnapshotFields,
  loadCoreSnapshotField,
  resolveCoreSnapshotPath
} from '../src/lib/api/core-snapshot.js';

function createJsonResponse(data, meta = { schemaVersion: 2 }) {
  const body = JSON.stringify({ data, meta });
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() {
      return body;
    },
    async json() {
      return JSON.parse(body);
    }
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('loadCoreSnapshotField preserves 1- and 2-arg caching, deduplication, and forceRefresh HTTP bypass', async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  let versionCounter = 0;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearCoreSnapshotCache();
  });
  clearCoreSnapshotCache();

  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    const parsed = new URL(url, 'https://boone.tools');
    const field = parsed.searchParams.get('field');
    if (field === 'version') {
      versionCounter += 1;
      return createJsonResponse({ current: `3.${versionCounter}.0` });
    }
    return createJsonResponse([{ status: 'Active', total_bond: '100', query: parsed.searchParams.get('fields') }]);
  };

  // 1-arg call + cache hit
  const v1 = await loadCoreSnapshotField('version');
  const v1Cached = await loadCoreSnapshotField('version');
  assert.deepEqual(v1, { current: '3.1.0' });
  assert.deepEqual(v1Cached, { current: '3.1.0' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.cache, undefined);

  // 2-arg call with query narrowing
  const n1 = await loadCoreSnapshotField('nodes', { fields: 'status,total_bond' });
  assert.equal(n1[0].query, 'status,total_bond');
  assert.equal(requests.length, 2);

  // forceRefresh bypasses 10s memory cache and sets fetch cache: 'no-cache'
  const v2 = await loadCoreSnapshotField('version', {}, { forceRefresh: true });
  assert.deepEqual(v2, { current: '3.2.0' });
  assert.equal(requests.length, 3);
  assert.equal(requests[2].options.cache, 'no-cache');

  // forceRefresh with revision passes rev query param and cache: 'no-cache'
  const v3 = await loadCoreSnapshotField('version', {}, {
    forceRefresh: true,
    revision: '2026-12-05T16:20:03.412Z#28965500'
  });
  assert.deepEqual(v3, { current: '3.3.0' });
  assert.equal(requests.length, 4);
  assert.equal(requests[3].options.cache, 'no-cache');
  assert.match(requests[3].url, /rev=2026-12-05T16%3A20%3A03\.412Z%2328965500/);

  // Subsequent normal call gets the fresh cached value without refetching
  const v3Cached = await loadCoreSnapshotField('version');
  assert.deepEqual(v3Cached, { current: '3.3.0' });
  assert.equal(requests.length, 4);

  // Newer revision without explicit forceRefresh still bypasses stale cache
  const v4 = await loadCoreSnapshotField('version', {}, {
    revision: '2026-12-05T16:20:09.000Z#28965501'
  });
  assert.deepEqual(v4, { current: '3.4.0' });
  assert.equal(requests.length, 5);
  assert.equal(requests[4].options.cache, 'no-cache');
});

test('invalidateCoreSnapshotFields clears all (field, query) variants for targeted fields only', async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  let seq = 0;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearCoreSnapshotCache();
  });
  clearCoreSnapshotCache();

  globalThis.fetch = async (url) => {
    seq += 1;
    requests.push(url);
    return createJsonResponse({ seq, url });
  };

  // Populate two distinct query variants of 'nodes' plus 'version' and 'mimir'.
  const nodesA1 = await loadCoreSnapshotField('nodes', { fields: 'status,total_bond' });
  const nodesB1 = await loadCoreSnapshotField('nodes', { fields: 'node_address,status,version' });
  const version1 = await loadCoreSnapshotField('version');
  const mimir1 = await loadCoreSnapshotField('mimir');
  assert.equal(requests.length, 4);

  // Invalidate only 'nodes' -> BOTH query variants must refetch; 'version' and 'mimir' stay cached.
  invalidateCoreSnapshotFields('nodes');
  const nodesA2 = await loadCoreSnapshotField('nodes', { fields: 'status,total_bond' });
  const nodesB2 = await loadCoreSnapshotField('nodes', { fields: 'node_address,status,version' });
  const version2 = await loadCoreSnapshotField('version');
  const mimir2 = await loadCoreSnapshotField('mimir');

  assert.notEqual(nodesA2.seq, nodesA1.seq);
  assert.notEqual(nodesB2.seq, nodesB1.seq);
  assert.equal(version2.seq, version1.seq);
  assert.equal(mimir2.seq, mimir1.seq);
  assert.equal(requests.length, 6);

  // Array invalidation clears multiple fields; empty/null clears all remaining.
  invalidateCoreSnapshotFields(['version']);
  const version3 = await loadCoreSnapshotField('version');
  const mimir3 = await loadCoreSnapshotField('mimir');
  assert.notEqual(version3.seq, version2.seq);
  assert.equal(mimir3.seq, mimir2.seq);
  assert.equal(requests.length, 7);

  invalidateCoreSnapshotFields(null);
  const mimir4 = await loadCoreSnapshotField('mimir');
  const nodesA3 = await loadCoreSnapshotField('nodes', { fields: 'status,total_bond' });
  assert.notEqual(mimir4.seq, mimir3.seq);
  assert.notEqual(nodesA3.seq, nodesA2.seq);
  assert.equal(requests.length, 9);
});

test('H3 race: stale in-flight completion never overwrites newer cache or deletes newer inflight slot', async (t) => {
  const originalFetch = globalThis.fetch;
  const deferreds = [];

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearCoreSnapshotCache();
  });
  clearCoreSnapshotCache();

  globalThis.fetch = () => {
    const deferred = createDeferred();
    deferreds.push(deferred);
    return deferred.promise;
  };

  // Case 1: Request 1 starts -> invalidated -> Request 2 starts -> Request 2 resolves first -> Request 1 resolves late.
  const req1 = loadCoreSnapshotField('nodes', { fields: 'status,version' });
  assert.equal(deferreds.length, 1);

  invalidateCoreSnapshotFields(['nodes']);

  const req2 = loadCoreSnapshotField('nodes', { fields: 'status,version' });
  assert.equal(deferreds.length, 2);

  // Request 2 resolves with fresh data.
  deferreds[1].resolve(createJsonResponse([{ version: '3.2.0', fresh: true }]));
  assert.deepEqual(await req2, [{ version: '3.2.0', fresh: true }]);

  // Request 1 resolves LATE with stale data -> must NOT overwrite cache!
  deferreds[0].resolve(createJsonResponse([{ version: '3.1.0', fresh: false }]));
  assert.deepEqual(await req1, [{ version: '3.1.0', fresh: false }]);

  const afterLateResolve = await loadCoreSnapshotField('nodes', { fields: 'status,version' });
  assert.deepEqual(afterLateResolve, [{ version: '3.2.0', fresh: true }]);
  assert.equal(deferreds.length, 2);

  // Case 2: Request 3 starts -> invalidated -> Request 4 starts -> Request 3 resolves FIRST while Request 4 is still pending.
  invalidateCoreSnapshotFields('nodes');
  const req3 = loadCoreSnapshotField('nodes', { fields: 'status,version' });
  assert.equal(deferreds.length, 3);

  invalidateCoreSnapshotFields('nodes');
  const req4 = loadCoreSnapshotField('nodes', { fields: 'status,version' });
  assert.equal(deferreds.length, 4);

  // Request 3 finishes BEFORE Request 4 -> must NOT write stale value AND must NOT clear Request 4's inflight slot!
  deferreds[2].resolve(createJsonResponse([{ version: '3.2.0-stale' }]));
  await req3;

  // Caller 5 joins Request 4's still-intact inflight slot (no 5th fetch!).
  const req5 = loadCoreSnapshotField('nodes', { fields: 'status,version' });
  assert.equal(deferreds.length, 4);

  deferreds[3].resolve(createJsonResponse([{ version: '3.3.0-fresh' }]));
  assert.deepEqual(await req4, [{ version: '3.3.0-fresh' }]);
  assert.deepEqual(await req5, [{ version: '3.3.0-fresh' }]);
  assert.deepEqual(
    await loadCoreSnapshotField('nodes', { fields: 'status,version' }),
    [{ version: '3.3.0-fresh' }]
  );

  // Case 3: Normal in-flight superseded by forceRefresh: true -> old completion cannot corrupt cache or inflight slot.
  invalidateCoreSnapshotFields();
  const req6 = loadCoreSnapshotField('version');
  const req7 = loadCoreSnapshotField('version', {}, { forceRefresh: true });
  assert.equal(deferreds.length, 6);

  deferreds[4].resolve(createJsonResponse({ current: 'old-version' }));
  await req6;

  // Coalescer still hits req7's inflight slot!
  const req8 = loadCoreSnapshotField('version');
  assert.equal(deferreds.length, 6);

  deferreds[5].resolve(createJsonResponse({ current: 'new-version' }));
  assert.deepEqual(await req7, { current: 'new-version' });
  assert.deepEqual(await req8, { current: 'new-version' });
  assert.deepEqual(await loadCoreSnapshotField('version'), { current: 'new-version' });

  // Case 4: Stale in-flight rejection after invalidation must not clear newer inflight slot.
  invalidateCoreSnapshotFields([]);
  const req9 = loadCoreSnapshotField('mimir');
  invalidateCoreSnapshotFields('mimir');
  const req10 = loadCoreSnapshotField('mimir');
  assert.equal(deferreds.length, 8);

  deferreds[6].reject(new Error('stale network failure'));
  await assert.rejects(() => req9, /stale network failure/);

  const req11 = loadCoreSnapshotField('mimir');
  assert.equal(deferreds.length, 8);

  deferreds[7].resolve(createJsonResponse({ HALTTRADING: 0 }));
  assert.deepEqual(await req10, { HALTTRADING: 0 });
  assert.deepEqual(await req11, { HALTTRADING: 0 });
});

test('resolveCoreSnapshotPath forwards forceRefresh/revision and skips historical height queries', async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearCoreSnapshotCache();
  });
  clearCoreSnapshotCache();

  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return createJsonResponse({ SYSTEMINCOMEBURNRATEBPS: 1200 });
  };

  assert.deepEqual(await resolveCoreSnapshotPath('/thorchain/mimir?height=100'), {
    handled: false,
    value: null
  });
  assert.deepEqual(await resolveCoreSnapshotPath('/thorchain/mimir', { blockHeight: 100 }), {
    handled: false,
    value: null
  });
  assert.equal(requests.length, 0);

  const res = await resolveCoreSnapshotPath('/thorchain/mimir/key/systemincomeburnratebps', {
    forceRefresh: true,
    revision: 'rev-9'
  });
  assert.deepEqual(res, { handled: true, value: '1200' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.cache, 'no-cache');
  assert.match(requests[0].url, /field=mimir/);
  assert.match(requests[0].url, /rev=rev-9/);
});
