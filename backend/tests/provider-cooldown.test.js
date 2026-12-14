import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from '../src/lib/config.js';
import { serializePgClient } from '../src/db/lock.js';

import {
  ProviderCooldownError,
  assertProviderAvailable,
  computeProviderCooldownMs,
  providerCooldownKeys,
  providerLifecycleHooks,
  isProviderGatewayRateLimitError,
  isProviderPayloadSizeError,
  isProviderPrunedStateError,
  isProviderQueryGasLimitError,
  isProviderQuotaExhaustedError,
  isProviderRateLimitError,
  isShortBurstRetryAfterError,
  recordProviderFailure,
  recordProviderSuccess
} from '../src/shared/provider-cooldown.js';

test('provider cooldown does not mistake a block height or hash containing 429 for throttling', async () => {
  const queries = [];
  const client = { query: async (sql, params) => (queries.push({ sql, params }), { rows: [] }) };
  for (const message of [
    'Request failed (500) for /thorchain/network?height=28429400',
    'HTTP 500 for https://gateway.liquify.com/chain/thorchain_rpc/tx?hash=0xA429B',
    'HTTP 500 for https://gateway.liquify.com/chain/thorchain_rpc/block?height=429'
  ]) {
    const error = Object.assign(new Error(message), { status: 500 });
    const before = Date.now();
    await recordProviderFailure('https://gateway.liquify.com/chain/thorchain_rpc', error, {
      client, enabled: true
    });
    const delay = Date.parse(queries.at(-1).params[3]) - before;
    assert.ok(delay >= config.providerFailureCooldownMs && delay < config.providerFailureCooldownMs + 1000,
      `ordinary failure should get the short cooldown, got ${delay}ms for ${message}`);
    assert.equal(isProviderRateLimitError(error), false);
  }
  assert.equal(isProviderRateLimitError(new Error('HTTP 429 Too Many Requests')), true);
  assert.equal(isProviderRateLimitError(new Error('Request failed (429)')), true);
});

test('provider cooldown honors Retry-After on a temporary 503 response', async () => {
  const queries = [];
  const client = { query: async (sql, params) => (queries.push({ sql, params }), { rows: [] }) };
  const retryAfterSeconds = Math.ceil(config.providerFailureCooldownMs / 1000) + 120;
  const before = Date.now();
  await recordProviderFailure(
    'https://gateway.liquify.com/chain/thorchain_rpc',
    Object.assign(new Error('HTTP 503 Service Unavailable'), { status: 503, retryAfterSeconds }),
    { client, enabled: true }
  );
  assert.equal(queries[0].params[0], 'global:gateway.liquify.com');
  assert.ok(Date.parse(queries[0].params[3]) >= before + retryAfterSeconds * 1000);
});

test('provider cooldown keeps non-429 Liquify failures inside their service lane', async () => {
  const queries = [];
  const client = {
    async query(sql, params) {
      queries.push({ sql, params });
      return { rows: [] };
    }
  };
  const error = Object.assign(new Error('Request failed (403)'), {
    status: 403,
    body: 'Too many breaches; temporarily blocked'
  });
  assert.equal(isProviderRateLimitError(error), true);
  await recordProviderFailure('https://gateway.liquify.com/chain/thorchain_api', error, {
    client,
    enabled: true
  });
  assert.equal(queries.length, 1);
  assert.equal(queries[0].params[0], 'service:gateway.liquify.com/chain/thorchain_api');
  assert.ok(Date.parse(queries[0].params[3]) > Date.now());
});

test('provider cooldown reserves the gateway-wide lane for 429 or Retry-After responses', async () => {
  const keys = providerCooldownKeys('https://gateway.liquify.com/chain/thorchain_midgard/v2');
  assert.deepEqual(keys, {
    global: 'global:gateway.liquify.com',
    service: 'service:gateway.liquify.com/chain/thorchain_midgard'
  });
  assert.equal(
    providerCooldownKeys('https://gateway.liquify.com/chain/thorchain_rpc', {
      scope: 'market snapshots'
    }).service,
    'service:gateway.liquify.com/chain/thorchain_rpc:market-snapshots'
  );
  const queries = [];
  const client = { query: async (sql, params) => (queries.push({ sql, params }), { rows: [] }) };
  await recordProviderFailure(
    'https://gateway.liquify.com/chain/thorchain_rpc',
    Object.assign(new Error('Too many requests'), { status: 429, retryAfterSeconds: 120 }),
    { client, enabled: true }
  );
  assert.equal(queries[0].params[0], 'global:gateway.liquify.com');
});

test('provider cooldown isolates dedicated Liquify endpoints without persisting API keys', async () => {
  const base = 'https://gateway.liquify.com/api=test-secret-value';
  const keys = providerCooldownKeys(base);
  assert.deepEqual(keys, {
    global: 'global:gateway.liquify.com/api=dedicated',
    service: 'service:gateway.liquify.com/api=dedicated'
  });
  assert.equal(JSON.stringify(keys).includes('test-secret-value'), false);

  const queries = [];
  const client = { query: async (sql, params) => (queries.push({ sql, params }), { rows: [] }) };
  await recordProviderFailure(
    base,
    Object.assign(new Error('Too many requests'), { status: 429 }),
    { client, enabled: true }
  );
  assert.equal(queries[0].params[0], 'global:gateway.liquify.com/api=dedicated');
});

test('provider cooldown does not open a breaker for endpoint-specific 404 responses', async () => {
  let queries = 0;
  await recordProviderFailure(
    'https://gateway.liquify.com/chain/thorchain_midgard/v2',
    Object.assign(new Error('not found'), { status: 404 }),
    { client: { query: async () => { queries += 1; return { rows: [] }; } }, enabled: true }
  );
  assert.equal(queries, 0);
});

test('provider cooldown skips blocked hosts and clears state after success', async () => {
  const queries = [];
  const client = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('where provider_key')) {
        return {
          rows: [{
            provider_key: 'global:gateway.liquify.com',
            blocked_until: '2099-07-27T13:00:00.000Z',
            last_error: 'rate limited'
          }]
        };
      }
      return { rows: [] };
    }
  };
  await assert.rejects(
    () => assertProviderAvailable('https://gateway.liquify.com/chain/thorchain_api', {
      client,
      enabled: true
    }),
    ProviderCooldownError
  );
  await recordProviderSuccess('https://gateway.liquify.com/chain/thorchain_api', {
    client,
    enabled: true
  });
  assert.equal(queries.at(-1).params[0], 'service:gateway.liquify.com/chain/thorchain_api');
});


test('oversized gRPC responses do not disable unrelated provider services', async () => {
  const queries = [];
  const client = { query: async (sql, params) => (queries.push({ sql, params }), { rows: [] }) };
  const error = Object.assign(new Error('Request failed (429) for /thorchain/queue/swap/paginated'), {
    status: 429,
    body: '{"code":8,"message":"grpc: received message larger than max (18456216 vs. 10485760)","details":[]}'
  });
  await recordProviderFailure('https://gateway.liquify.com/chain/thorchain_api', error, { client, enabled: true });
  assert.equal(isProviderRateLimitError(error), false);
  assert.equal(isProviderGatewayRateLimitError(error), false);
  assert.equal(queries.length, 0, 'a request-size error must not open any provider-wide circuit');
});

test('payload-size classification preserves explicit provider backoff', async () => {
  const queries = [];
  const client = { query: async (sql, params) => (queries.push({ sql, params }), { rows: [] }) };
  const error = Object.assign(new Error('Request failed (429)'), {
    status: 429,
    body: { code: 8, message: 'grpc: received message larger than max (18456216 vs. 10485760)' },
    retryAfterSeconds: 3600
  });
  assert.equal(isProviderPayloadSizeError(error), true);
  assert.equal(isProviderRateLimitError(error), true);
  assert.equal(isProviderGatewayRateLimitError(error), true);
  const before = Date.now();
  await recordProviderFailure('https://gateway.liquify.com/chain/thorchain_api', error, { client, enabled: true });
  assert.equal(queries[0].params[0], 'global:gateway.liquify.com');
  assert.ok(Date.parse(queries[0].params[3]) >= before + 3_600_000);
});

test('gRPC resource exhaustion alone is not mistaken for an oversized response', () => {
  const error = Object.assign(new Error('Request failed (429)'), {
    status: 429,
    body: '{"code":8,"message":"rate limit exceeded"}'
  });
  assert.equal(isProviderPayloadSizeError(error), false);
  assert.equal(isProviderRateLimitError(error), true);
});

test('provider availability ignores legacy payload-size cooldowns but still honors real blocked lanes', async () => {
  const legacy = {
    provider_key: 'global:gateway.liquify.com',
    blocked_until: '2099-07-27T13:00:00.000Z',
    last_error: 'Request failed (429) for /thorchain/queue/swap/paginated {"code":8,"message":"grpc: received message larger than max (18456216 vs. 10485760)"}',
    failure_count: 12
  };
  let rows = [legacy];
  const options = { client: { query: async () => ({ rows }) }, enabled: true };
  const base = 'https://gateway.liquify.com/chain/thorchain_api';
  await assert.doesNotReject(assertProviderAvailable(base, options));
  rows = [legacy, {
    provider_key: 'service:gateway.liquify.com/chain/thorchain_api',
    blocked_until: '2099-07-27T13:00:00.000Z',
    last_error: 'HTTP 503 Service Unavailable'
  }];
  await assert.rejects(assertProviderAvailable(base, options), ProviderCooldownError);
  rows = [{ ...legacy, last_error: `${legacy.last_error} [Retry-After: 3600s]` }];
  await assert.rejects(assertProviderAvailable(base, options), ProviderCooldownError);
});

test('pruned historical RPC height errors do not open service or global circuit breakers', async () => {
  const queries = [];
  const client = { query: async (sql, params) => (queries.push({ sql, params }), { rows: [] }) };
  const prunedHttp500 = Object.assign(new Error('HTTP 500 Internal Server Error for /block_results?height=20477443'), {
    status: 500,
    body: '{"jsonrpc":"2.0","id":-1,"error":{"code":-32603,"message":"Internal error","data":"height 20477443 is not available, lowest height is 28616001"}}'
  });
  const prunedAbci = new Error('failed to load state at height 27633978; no commit info found (latest height: 28965562): not found');

  for (const error of [prunedHttp500, prunedAbci]) {
    assert.equal(isProviderPrunedStateError(error), true);
    await recordProviderFailure('https://gateway.liquify.com/chain/thorchain_rpc', error, { client, enabled: true });
  }
  assert.equal(queries.length, 0, 'pruned historical heights must not trip shared RPC breakers');

  // An explicit 429 or Retry-After still opens a breaker even if the body mentions a height.
  const throttled = Object.assign(new Error('Request failed (429)'), {
    status: 429,
    body: 'height 20477443 is not available',
    retryAfterSeconds: 60
  });
  await recordProviderFailure('https://gateway.liquify.com/chain/thorchain_rpc', throttled, { client, enabled: true });
  assert.equal(queries.length, 1);
  assert.equal(queries[0].params[0], 'global:gateway.liquify.com');
});

test('serializePgClient and provider cooldown serialize concurrent queries on a single pg client without stalling on errors', async () => {
  let active = 0;
  let maxActive = 0;
  const order = [];
  const rawClient = {
    async query(sql, params) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`start:${params?.[0] || sql}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      order.push(`end:${params?.[0] || sql}`);
      if (sql === 'fail-once') throw new Error('boom');
      return { rows: [] };
    }
  };

  const wrapped = serializePgClient(rawClient);
  assert.equal(serializePgClient(wrapped), wrapped);
  assert.equal(serializePgClient(rawClient), wrapped);

  // Pool-like objects are left untouched so pool queries remain concurrent.
  const fakePool = { connect: async () => rawClient, totalCount: 4, query: async () => ({ rows: [] }) };
  assert.equal(serializePgClient(fakePool), fakePool);

  const settled = await Promise.allSettled([
    wrapped.query('select 1', ['q1']),
    wrapped.query('fail-once', ['q2']),
    assertProviderAvailable('https://gateway.liquify.com/chain/thorchain_api', { client: rawClient, enabled: true }),
    assertProviderAvailable('https://thornode.ninerealms.com', { client: wrapped, enabled: true }),
    recordProviderFailure(
      'https://gateway.liquify.com/chain/thorchain_rpc',
      Object.assign(new Error('HTTP 503 Service Unavailable'), { status: 503 }),
      { client: rawClient, enabled: true }
    ),
    recordProviderSuccess('https://thornode.ninerealms.com', { client: wrapped, enabled: true })
  ]);

  assert.equal(maxActive, 1, 'single pg.Client must never execute overlapping queries');
  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(settled[2].status, 'fulfilled');
  assert.equal(settled[3].status, 'fulfilled');
  assert.equal(settled[4].status, 'fulfilled');
  assert.equal(settled[5].status, 'fulfilled');
  assert.equal(order[0], 'start:q1');
  assert.equal(order[1], 'end:q1');
  assert.equal(order[2], 'start:q2');
  assert.equal(order[3], 'end:q2');
});

test('burst 429 rate limits use short graduated cooldowns while quota exhaustion keeps the long lockout', async () => {
  const queries = [];
  const client = { query: async (sql, params) => (queries.push({ sql, params }), { rows: [] }) };

  // 1) Cloudflare 429 with Retry-After: 10s -> 30s floor and 120s short-burst cap (NOT 1 hour)
  const cfBurst = Object.assign(new Error('Request failed (429) for /thorchain/queue/scheduled'), {
    status: 429,
    retryAfterSeconds: 10,
    body: '{"title":"Error 1015: You are being rate limited"}'
  });
  assert.equal(isProviderQuotaExhaustedError(cfBurst), false);
  assert.equal(isShortBurstRetryAfterError(cfBurst), true);
  let before = Date.now();
  await recordProviderFailure('https://public-thornode.nativeswap.io', cfBurst, { client, enabled: true });
  let delay = Date.parse(queries.at(-1).params[3]) - before;
  assert.ok(delay >= 29_000 && delay <= 35_000, `expected ~30s burst cooldown, got ${delay}ms`);
  assert.equal(
    queries.at(-1).params[4],
    Math.ceil(config.providerShortBurstRateLimitMaxCooldownMs / 1000)
  );
  assert.equal(computeProviderCooldownMs(cfBurst, { consecutiveRateLimits: 0 }), 30_000);
  assert.equal(computeProviderCooldownMs(cfBurst, { consecutiveRateLimits: 1 }), 60_000);
  assert.equal(computeProviderCooldownMs(cfBurst, { consecutiveRateLimits: 2 }), 120_000);
  assert.equal(computeProviderCooldownMs(cfBurst, { consecutiveRateLimits: 6 }), 120_000);

  // 2) Liquify sliding-window burst 429 without Retry-After -> 60s base cooldown (NOT 1 hour)
  const liquifyBurst = Object.assign(new Error('Request failed (429) for /thorchain/queue/outbound'), {
    status: 429,
    body: 'Slow down you have hit your request rate limit'
  });
  assert.equal(isProviderQuotaExhaustedError(liquifyBurst), false);
  before = Date.now();
  await recordProviderFailure('https://gateway.liquify.com/chain/thorchain_api', liquifyBurst, { client, enabled: true });
  delay = Date.parse(queries.at(-1).params[3]) - before;
  assert.ok(
    delay >= config.providerBurstRateLimitCooldownMs - 1000 && delay <= config.providerBurstRateLimitCooldownMs + 2000,
    `expected ~60s burst cooldown, got ${delay}ms`
  );

  // 3) True quota exhaustion keeps the full 1-hour rate-limit lockout
  const quotaErr = Object.assign(new Error('Request failed (429)'), {
    status: 429,
    body: 'Daily request limit exceeded'
  });
  assert.equal(isProviderQuotaExhaustedError(quotaErr), true);
  before = Date.now();
  await recordProviderFailure('https://gateway.liquify.com/chain/thorchain_api', quotaErr, { client, enabled: true });
  delay = Date.parse(queries.at(-1).params[3]) - before;
  assert.ok(delay >= config.providerRateLimitCooldownMs - 1000, `expected 1h quota cooldown, got ${delay}ms`);

  // 4) Graduated escalation across repeated waves caps at rateLimitCooldownMs
  assert.equal(computeProviderCooldownMs(liquifyBurst, { consecutiveRateLimits: 0 }), 60_000);
  assert.equal(computeProviderCooldownMs(liquifyBurst, { consecutiveRateLimits: 1 }), 120_000);
  assert.equal(computeProviderCooldownMs(liquifyBurst, { consecutiveRateLimits: 2 }), 240_000);
  assert.equal(computeProviderCooldownMs(liquifyBurst, { consecutiveRateLimits: 6 }), 3_600_000);
});

test('CosmWasm query gas-limit 500 errors do not trip provider-wide service breakers', async () => {
  const queries = [];
  const client = { query: async (sql, params) => (queries.push({ sql, params }), { rows: [] }) };
  const wasmGasErr = Object.assign(
    new Error('Request failed (500) for /cosmwasm/wasm/v1/contract/thor1enhmz57mpn4umspa8hqgqwwqpe02q4hpqmqr0k2zftxr8fu3nxmqjy3tqx/smart/eyJzdGF0ZSI6e319'),
    {
      status: 500,
      body: '{"code":2,"message":"out of gas in location: wasm contract; gasWanted: 3000000, gasUsed: 3024610: out of gas","details":[]}'
    }
  );
  assert.equal(isProviderQueryGasLimitError(wasmGasErr), true);
  await recordProviderFailure('https://public-thornode.nativeswap.io', wasmGasErr, { client, enabled: true });
  assert.equal(queries.length, 0, 'deterministic wasm query gas limit must not open provider-wide circuit breaker');
});

test('expired global rate-limit breakers apply brief recovery jitter and clear failure_count on first success', async () => {
  const queries = [];
  let failureCount = 4;
  const expiredAt = new Date(Date.now() - 10).toISOString();
  const client = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('from provider_circuit_breakers')) {
        return {
          rows: failureCount > 0 ? [{
            provider_key: 'global:public-thornode.nativeswap.io',
            blocked_until: expiredAt,
            last_error: 'Request failed (429) [Retry-After: 10s]',
            failure_count: failureCount
          }] : []
        };
      }
      if (sql.includes('set failure_count = 0')) {
        failureCount = 0;
      }
      return { rows: [] };
    }
  };
  const hooks = providerLifecycleHooks({
    client,
    enabled: true,
    recoveryJitterMs: 50,
    random: () => 0.5
  });
  const t0 = Date.now();
  await hooks.beforeRequest({ base: 'https://public-thornode.nativeswap.io' });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 10, `expected brief recovery jitter after recent expiry, got ${elapsed}ms`);

  // First success resets global failure_count in Postgres.
  await hooks.onProviderSuccess({ base: 'https://public-thornode.nativeswap.io' });
  const resetQuery = queries.find((q) => q.sql.includes('set failure_count = 0'));
  assert.ok(resetQuery, 'expected recovery success to reset expired global breaker');
  assert.equal(resetQuery.params[0], 'global:public-thornode.nativeswap.io');
  assert.equal(failureCount, 0);

  // Subsequent healthy requests incur zero extra recovery UPDATE queries.
  const countBefore = queries.length;
  await hooks.beforeRequest({ base: 'https://public-thornode.nativeswap.io' });
  await hooks.onProviderSuccess({ base: 'https://public-thornode.nativeswap.io' });
  assert.equal(queries.length - countBefore, 1, 'only the SELECT check should run once healthy');
});
