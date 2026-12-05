import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as tick } from 'node:timers/promises';
import { DAY_SECONDS, buildFinancialsPoints, buildLiveFinancialsPoint, daySeconds } from '../../shared/financials/model.js';
import { handleFinancials } from '../src/handlers/financials.js';
import { ageFinancialsPayload } from '../src/shared/financials-read-model.js';
import { createFinancialsService } from '../src/shared/financials-service.js';
import {
  createFinancialRpcArchiveFloorReader, createFinancialsProviderRequest, FINANCIALS_DAILY_EARNINGS_NAMESPACE, nextPhaseAlignedDelayMs,
  publishFinancialsSnapshots, readFinancialClosingBlockFromLedger, readFinancialLiveBondFromCore, runFinancialsCollector
} from '../src/jobs/financials.js';

const now = Date.parse('2026-09-10T12:00:00Z');
const today = daySeconds('2026-09-10');
const point = buildLiveFinancialsPoint({ from: today, through: today + 12 * 3600,
  swaps: { totalVolume: '100000000', totalVolumeUSD: '200' },
  earnings: { earnings: '100000000', bondingEarnings: '100000000', runePriceUSD: '2' }
});
const payload = { range: '30d', points: [point], asOf: new Date(now).toISOString(), throughDay: point.day,
  stale: false, live: { day: point.day, through: new Date(now).toISOString(), stale: false },
  bonding: { days: 0, pending: 1 }
};
const model = { key: 'financials:30d:v1', payload, generatedAt: new Date(now).toISOString(), stale: false };

test('Production Financials GET reads a bounded read-model key and never calls a provider', async () => {
  const keys = [];
  const response = await handleFinancials({}, new URL('http://localhost/financials'), {
    now: () => now,
    getReadModel: async (key) => { keys.push(key); return model; }
  });
  assert.deepEqual(keys, ['financials:30d:v1']);
  assert.equal(response.status, 200);
  assert.equal(response.body.points[0].incomeUsd, 2);
  assert.equal(response.headers['X-Boone-Read-Model-Stale'], '0');
  assert.match(response.headers['Cache-Control'], /max-age=15/);
  const invalid = await handleFinancials({}, new URL('http://localhost/financials?range=unbounded'), {
    getReadModel: () => { throw new Error('must not read'); }
  });
  assert.equal(invalid.status, 400);
  const cold = await handleFinancials({}, new URL('http://localhost/financials'), { getReadModel: async () => null });
  assert.equal(cold.status, 503);
  assert.equal(cold.headers['Retry-After'], '30');
  const source = await readFile(new URL('../src/handlers/financials.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /financials-service|fetch\(|requestFromProviders/);
});

test('GET recomputes source freshness even when a saved snapshot was initially fresh', async () => {
  const response = await handleFinancials({}, new URL('http://localhost/financials'), {
    now: () => now + 11 * 60_000, getReadModel: async () => model
  });
  assert.equal(response.body.stale, true);
  assert.equal(response.body.live.stale, true);
  assert.equal(response.headers['X-Boone-Read-Model-Stale'], '1');
});

test('A stopped publisher cannot present yesterday partial as today or as a completed day', () => {
  const completed = buildFinancialsPoints({ from: today - 29 * DAY_SECONDS, to: today });
  completed.at(-1).incomeUsd = 123;
  const aged = ageFinancialsPayload({ ...payload, points: [...completed, point] }, now + DAY_SECONDS * 1000);
  assert.equal(aged.points.length, 30);
  assert.equal(aged.points.at(-1).day, '2026-09-11');
  assert.equal(aged.points.at(-1).partial, true);
  assert.equal(aged.points.at(-1).incomeUsd, null);
  assert.equal(aged.points.find((row) => row.day === '2026-09-10').incomeUsd, null);
  assert.equal(aged.points.find((row) => row.day === '2026-09-09').incomeUsd, 123);
  assert.equal(aged.live.through, null);
  assert.equal(payload.points[0].incomeUsd, 2, 'cached input must not be mutated');
});

test('Collector snapshots are read-only and do not start provider acquisition', async () => {
  const service = createFinancialsService({ now: () => now,
    fetchImpl: () => { throw new Error('read must not fetch'); }
  });
  try {
    const snapshot = await service.getSnapshot();
    assert.equal(snapshot.points.length, 30);
    assert.equal(snapshot.stale, true);
    assert.equal(snapshot.bonding.pending, 0);
    assert.equal(snapshot.points.at(-1).partial, true);
  } finally { await service.stop(); }
});

test('a Midgard cooldown keeps unstarted bond days queued with parallel RPC enabled', async () => {
  let actionCalls = 0;
  const service = createFinancialsService({ now: () => now, requestSpacingMs: 0, rpcConcurrency: 6,
    requestJson: async url => {
      if (url.endsWith('/health')) return { inSync: true, lastAggregated: { timestamp: now / 1000, height: 28290000 } };
      if (url.includes('/actions?')) {
        actionCalls++;
        throw Object.assign(new Error('Midgard HTTP 429'), { status: 429 });
      }
      const params = new URL(url, 'https://provider.invalid').searchParams;
      const from = Number(params.get('from'));
      return { intervals: Array.from({ length: Number(params.get('count')) }, (_, i) => ({
        startTime: String(from + i * DAY_SECONDS), endTime: String(from + (i + 1) * DAY_SECONDS),
        totalVolume: '100000000', totalVolumeUSD: '200', earnings: '100000000', runePriceUSD: '2'
      })) };
    }
  });
  try {
    await service.refreshHistory();
    await tick();
    const snapshot = await service.getSnapshot();
    assert.ok(actionCalls <= 6, 'no fresh provider traffic beyond the started worker window');
    assert.ok(snapshot.bonding.pending >= 20, 'cooldown must not drain unstarted days as failed attempts');
  } finally { await service.stop(); }
});

test('Reward evidence refresh coalesces reads and preserves verified history after a ledger outage', async () => {
  const priorDay = today - DAY_SECONDS;
  let calls = 0;
  let fail = false;
  const service = createFinancialsService({ now: () => now,
    fetchImpl: () => { throw new Error('evidence refresh must not fetch providers'); },
    readRewardAccounting: async window => {
      calls++;
      assert.equal(window.through, today);
      if (fail) throw new Error('ledger unavailable');
      return { '2026-09-09': { from: priorDay, through: today, complete: true,
        revshareE8: '0', method: 'before-first-finalized-revshare-payout',
        reserveEmissionsE8: '4822', emissionsComplete: true,
        emissionsMethod: 'historical-reserve-formula-v1' } };
    }
  });
  try {
    await Promise.all([service.refreshRewardAccounting(), service.refreshRewardAccounting()]);
    assert.equal(calls, 1);
    const first = await service.getSnapshot();
    assert.equal(first.points.at(-2).reserveEmissionsRune, 0.00004822);
    assert.equal(first.points.at(-2).revshareRune, 0);
    assert.equal(first.points.at(-1).reserveEmissionsRune, null);
    assert.equal(first.rewardAccounting.completeDays, 1);
    fail = true;
    await service.refreshRewardAccounting();
    const stale = await service.getSnapshot();
    assert.equal(stale.points.at(-2).reserveEmissionsRune, 0.00004822);
    assert.equal(stale.rewardAccounting.error, 'ledger unavailable');
  } finally { await service.stop(); }
});

test('Publisher persists each allowed range, coalesces unchanged snapshots, and leaves empty models untouched', async () => {
  const calls = [];
  const published = new Map();
  const service = { getSnapshot: async (range) => ({ ...payload, range }) };
  const options = { now: () => now, published, publish: async (key, body, config) => calls.push({ key, body, config }) };
  await publishFinancialsSnapshots(service, {}, options);
  await publishFinancialsSnapshots(service, {}, options);
  assert.deepEqual(calls.map(({ key }) => key), ['financials:30d:v1', 'financials:90d:v1', 'financials:1y:v1', 'financials:all:v1']);
  assert.equal(calls[0].config.sourceUpdatedAt, payload.live.through);
  assert.equal(calls[0].config.ttlMs, 120000);
  await publishFinancialsSnapshots({ getSnapshot: async (range) => ({ range, points: [{ volumeRune: null, incomeRune: null }] }) }, {}, options);
  assert.equal(calls.length, 4);
});

test('Live publication continues while historical acquisition is blocked and shutdown joins the collector', async () => {
  const abort = new AbortController();
  let releaseHistory;
  let liveRefreshes = 0;
  let stopped = 0;
  const calls = [];
  const service = {
    refreshHistory: () => new Promise((resolve) => { releaseHistory = resolve; }),
    refreshLive: async () => { liveRefreshes++; },
    getSnapshot: async (range) => ({ ...payload, range }),
    stop: async () => { stopped++; releaseHistory?.(); }
  };
  await runFinancialsCollector({ service, signal: abort.signal, lockRunner: async (_key, work) => work({}),
    publish: async (key) => { calls.push(key); abort.abort(); }
  });
  assert.ok(liveRefreshes > 0);
  assert.equal(calls.length, 4);
  assert.equal(stopped, 1);
});

test('Financials provider transport is allowlisted, bounded, and uses shared lifecycle hooks', async () => {
  let request;
  const get = createFinancialsProviderRequest({}, { transport: async (options) => { request = options; return {}; } });
  const controller = new AbortController();
  await get('/health', { lane: 'day-details', midgardBudgetClass: 'bulk', signal: controller.signal });
  assert.equal(request.timeoutMs, 60000);
  assert.equal(request.path, '/health');
  assert.equal(typeof request.beforeRequest, 'function');
  assert.equal(typeof request.onProviderError, 'function');
  assert.equal(request.midgardBudgetClass, 'bulk');
  assert.equal(request.request.signal, controller.signal);
  assert.throws(() => get('https://untrusted.example/health'), /service base/);
});

test('managed day maintenance starts independently and joins the collector shutdown signal', async () => {
  const controller = new AbortController();
  let dayOptions;
  const service = { refreshHistory: async () => {}, refreshLive: async () => {},
    getSnapshot: async range => ({ ...payload, range }), stop: async () => {} };
  await runFinancialsCollector({ service, signal: controller.signal, lockRunner: async (_key, work) => work({}),
    refreshDayDetails: async (_client, options) => { dayOptions = options; },
    publish: async () => controller.abort() });
  assert.equal(typeof dayOptions.getJson, 'function');
  assert.equal(dayOptions.signal.aborted, true);
});

test('collector separates bounded saved-transaction verification from bulk day acquisition', async () => {
  const controller = new AbortController();
  const requests = [];
  let dayOptions, verificationOptions;
  const service = { refreshHistory: async () => {}, refreshLive: async () => {},
    getSnapshot: async range => ({ ...payload, range }), stop: async () => {} };
  await runFinancialsCollector({ service, signal: controller.signal, lockRunner: async (_key, work) => work({}),
    providerTransport: async options => { requests.push(options); return { actions: [] }; },
    refreshDayDetails: async (_client, options) => {
      dayOptions = options;
      await options.getJson('/actions?limit=50&offset=100');
    },
    verifySwapCandidates: async (_client, options) => {
      verificationOptions = options;
      await options.getJson(`/actions?txid=${'A'.repeat(64)}&limit=50`);
    },
    publish: async () => controller.abort()
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(request => request.midgardBudgetClass), ['bulk', 'verification']);
  assert.deepEqual(requests.map(request => request.providerScope), ['financials-day-details', 'financials-swap-verification']);
  assert.equal(verificationOptions.maxRequests, 5, 'each 30-second verification pass remains bounded');
  assert.equal(verificationOptions.poolScopes, true);
  assert.equal(verificationOptions.signal, dayOptions.signal);
  assert.ok(requests.every(request => request.request.signal === dayOptions.signal));
  assert.equal(dayOptions.signal.aborted, true);
});

test('Reward archive repair and Reserve reconstruction run independently of live publication', async () => {
  const abort = new AbortController();
  const calls = [];
  const service = {
    refreshHistory: async () => {}, refreshLive: async () => {},
    refreshRewardAccounting: async () => {},
    getSnapshot: async (range) => ({ ...payload, range }), stop: async () => {}
  };
  await runFinancialsCollector({ service, signal: abort.signal, lockRunner: async (_key, work) => work({}),
    repairRewards: async (_client, options) => { calls.push(['archive', options]); return { repaired: 0 }; },
    repairEmissions: async (_client, options) => { calls.push(['emissions', options]); return { repaired: 0 }; },
    publish: async () => abort.abort()
  });
  assert.deepEqual(calls.map(([lane]) => lane), ['archive', 'emissions']);
  assert.equal(calls[0][1].from, daySeconds('2026-10-07'));
  assert.equal(calls[0][1].limit, 2000);
  assert.equal(calls[0][1].budgetMs, 20_000);
  assert.equal(typeof calls[1][1].getJson, 'function');
  assert.equal(calls[1][1].limit, 5000);
  assert.equal(calls[0][1].signal.aborted, true);
});

test('nextPhaseAlignedDelayMs aligns 30s/60s to :00:25 and 5m to :00:30', () => {
  // At 00:00:00 UTC, 30s with 25s offset waits 25s -> 00:00:25
  assert.equal(nextPhaseAlignedDelayMs(30_000, 25_000, Date.parse('2026-09-10T00:00:00Z')), 25_000);
  // At 00:00:26 UTC, next 30s slot with 25s offset is 00:00:55 (29s away)
  assert.equal(nextPhaseAlignedDelayMs(30_000, 25_000, Date.parse('2026-09-10T00:00:26Z')), 29_000);
  // At 00:05:25 UTC, 5m with 30s offset waits 5s -> 00:05:30
  assert.equal(nextPhaseAlignedDelayMs(300_000, 30_000, Date.parse('2026-09-10T00:05:25Z')), 5_000);
  // Exact boundary advances a full interval rather than returning 0
  assert.equal(nextPhaseAlignedDelayMs(300_000, 30_000, Date.parse('2026-09-10T00:05:30Z')), 300_000);
});

test('collector charges day-detail /health probes to live budget while keeping /actions on bulk', async () => {
  const controller = new AbortController();
  const requests = [];
  const service = {
    refreshHistory: async () => {},
    refreshLive: async () => {},
    getSnapshot: async range => ({ ...payload, range }),
    stop: async () => {}
  };
  await runFinancialsCollector({
    service,
    signal: controller.signal,
    lockRunner: async (_key, work) => work({}),
    providerTransport: async options => { requests.push(options); return { inSync: true, actions: [] }; },
    refreshDayDetails: async (_client, options) => {
      await options.getJson('/health');
      await options.getJson('/actions?limit=50');
      controller.abort();
    },
    publish: async () => {}
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].path, '/health');
  assert.equal(requests[0].midgardBudgetClass, 'live');
  assert.equal(requests[1].path, '/actions?limit=50');
  assert.equal(requests[1].midgardBudgetClass, 'bulk');
});

test('readFinancialClosingBlockFromLedger proves closing height from adjacent blocks and fails closed on gaps', async () => {
  const dayStart = daySeconds('2026-09-10');
  const nextMidnightSec = dayStart + DAY_SECONDS;
  const proven = await readFinancialClosingBlockFromLedger({
    query: async () => ({
      rows: [{ height: '28000010', ts: nextMidnightSec - 3 }]
    })
  }, { from: dayStart, to: nextMidnightSec });
  assert.deepEqual(proven, { height: 28000010, timestamp: nextMidnightSec - 3, blockTimeVerified: true });

  const gapped = await readFinancialClosingBlockFromLedger({
    query: async () => ({ rows: [] })
  }, { from: dayStart, to: nextMidnightSec });
  assert.equal(gapped, null, 'missing adjacent closing boundary must return null and fall back');
});

test('readFinancialLiveBondFromCore sums active total_bond from fresh thornode-core and rejects stale observations', async () => {
  const freshNow = Date.parse('2026-09-10T12:00:00Z');
  const makeReader = (observedAt) => async () => ({
    generatedAt: new Date(observedAt).toISOString(),
    payload: {
      lastblock: [{ chain: 'BTC', thorchain: 28500000 }],
      field_meta: { nodes: { fetched_at: new Date(observedAt).toISOString() } },
      nodes: [
        { status: 'Active', total_bond: '100000000000' },
        { status: 'Active', total_bond: '250000000000' },
        { status: 'Standby', total_bond: '999000000000' }
      ]
    }
  });
  const live = await readFinancialLiveBondFromCore({}, { now: () => freshNow, readModel: makeReader(freshNow - 60_000) });
  assert.equal(live.height, 28500000);
  assert.equal(live.activeNodes, 2);
  assert.equal(live.activeBondE8, '350000000000');

  const stale = await readFinancialLiveBondFromCore({}, { now: () => freshNow, readModel: makeReader(freshNow - 20 * 60_000) });
  assert.equal(stale, null, 'stale thornode-core observation fails closed');
});

test('publishFinancialsSnapshots persists and coalesces financials-daily-earnings:v1 for protocol-fee-comparison', async () => {
  const earningsWrites = [];
  const published = new Map();
  const earnings = {
    schema: FINANCIALS_DAILY_EARNINGS_NAMESPACE,
    watermark: today,
    days: { '2026-09-09': { liquidityFees: '60000000', blockRewards: '40000000', runePriceUSD: '2' } }
  };
  const service = {
    getSnapshot: async range => ({ ...payload, range }),
    getCompletedEarnings: () => earnings
  };
  const options = {
    now: () => now,
    published,
    publish: async () => {},
    saveEarnings: async value => earningsWrites.push(value)
  };
  await publishFinancialsSnapshots(service, {}, options);
  await publishFinancialsSnapshots(service, {}, options);
  assert.equal(earningsWrites.length, 1, 'identical completed daily earnings snapshot coalesces');
  assert.deepEqual(earningsWrites[0], earnings);
});

test('createFinancialRpcArchiveFloorReader probes all RPCs, returns earliest retention, caches 6h, and fails closed on partial errors', async () => {
  let clock = Date.parse('2026-12-05T02:00:00Z');
  let calls = 0;
  let failSecond = false;
  const reader = createFinancialRpcArchiveFloorReader({}, {
    rpcUrls: ['https://rpc-a.invalid', 'https://rpc-b.invalid'],
    now: () => clock,
    transport: async ({ bases, path: route }) => {
      calls++;
      assert.equal(route, '/status');
      if (bases[0] === 'https://rpc-a.invalid') {
        return {
          result: {
            node_info: { network: 'thorchain-1' },
            sync_info: {
              catching_up: false,
              earliest_block_height: '28616001',
              earliest_block_time: '2026-11-10T17:10:05Z'
            }
          }
        };
      }
      if (failSecond) throw new Error('rpc-b unreachable');
      return {
        result: {
          node_info: { network: 'thorchain-1' },
          sync_info: {
            catching_up: false,
            earliest_block_height: '27984001',
            earliest_block_time: '2026-09-26T02:01:06Z'
          }
        }
      };
    }
  });

  // Concurrent callers coalesce into one probe pass and pick the minimum earliest_block_time.
  const [first, second] = await Promise.all([reader(), reader()]);
  assert.equal(calls, 2);
  assert.equal(first.earliestBlockHeight, 27984001);
  assert.equal(first.earliestBlockTimeMs, Date.parse('2026-09-26T02:01:06Z'));
  assert.deepEqual(second, first);

  // Cached within 6h.
  clock += 5 * 60 * 60_000;
  await reader();
  assert.equal(calls, 2);

  // Expires after 6h; partial RPC error fails closed (returns null) and retries after 5m.
  clock += 2 * 60 * 60_000;
  failSecond = true;
  assert.equal(await reader(), null);
  assert.equal(calls, 4);

  clock += 2 * 60_000;
  assert.equal(await reader(), null);
  assert.equal(calls, 4, 'short 5m retry window prevents status spam during RPC outage');

  clock += 4 * 60_000;
  failSecond = false;
  const recovered = await reader();
  assert.equal(recovered.earliestBlockHeight, 27984001);
  assert.equal(calls, 6);
});
