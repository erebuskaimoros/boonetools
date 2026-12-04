import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AFFILIATE_DAILY_MAX_PAGES,
  AFFILIATE_DEFAULT_MAX_PAGES,
  AFFILIATE_REFRESH_MS,
  AFFILIATE_TAIL_OVERLAP_SECONDS,
  refreshAffiliateQueue,
  refreshAffiliateRange,
  affiliateActionIdentity
} from '../src/shared/dynamic-fee-affiliate-ingestion.js';

const from = Date.parse('2026-08-01T00:00:00Z') / 1000;
const action = (id, date = from + 60) => ({ date: String(BigInt(date) * 1000000000n), height: '10', status: 'success', in: [{ txID: id, coins: [{ amount: '100000000', asset: 'BTC.BTC' }] }], pools: ['BTC.BTC', 'ETH.ETH'], metadata: { swap: { inPriceUSD: '2' } } });
function fixture() {
  const actions = new Map(); const ranges = [];
  const job = { affiliate: 'ss', scan_from: from, scan_to: from + 86400, page_token: '', scan_watermark: from + 3 * 86400, source_base: 'test-provider' };
  return { actions, ranges, job, options: {
    nowMs: (from + 4 * 86400) * 1000,
    savePage: async (_client, state, page, token) => { for (const item of page) actions.set(affiliateActionIdentity(item), item); job.page_token = token; },
    loadActions: async () => [...actions.values()],
    finishRange: async (_client, state, points) => { ranges.push(points); job.page_token = ''; }
  } };
}

test('affiliate scan saves each successful page and resumes after failure without rescanning', async () => {
  const f = fixture(); const calls = [];
  await assert.rejects(refreshAffiliateRange({}, f.job, { ...f.options, maxPages: 2, fetchActions: async (params) => {
    calls.push(params); if (params.prevPageToken) throw new Error('rate limited');
    return { actions: [action('abc')], meta: { prevPageToken: 'next' } };
  } }), /rate limited/);
  assert.equal(f.actions.size, 1); assert.equal(f.job.page_token, 'next'); assert.equal(f.ranges.length, 0);
  const result = await refreshAffiliateRange({}, f.job, { ...f.options, maxPages: 2, fetchActions: async (params) => {
    calls.push(params); return params.prevPageToken === 'last' ? { actions: [], meta: {} }
      : { actions: [action('ABC'), action('def', from + 120)], meta: { prevPageToken: 'last' } };
  } });
  assert.equal(calls[2].prevPageToken, 'next'); assert.equal(result.complete, true);
  assert.equal(f.ranges[0][0].routeCount, 2); assert.equal(f.ranges[0][0].legVolumeUsd, 8);
  assert.ok(f.ranges[0][0].completed_at);
});

test('page budget preserves progress without certifying a partially scanned day', async () => {
  const f = fixture();
  const result = await refreshAffiliateRange({}, f.job, { ...f.options, maxPages: 1, fetchActions: async () => ({ actions: [action('one')], meta: { prevPageToken: 'next' } }) });
  assert.equal(result.complete, false); assert.equal(f.job.page_token, 'next'); assert.equal(f.ranges.length, 0);
});

test('pending actions and source watermark lag keep closed-looking days incomplete', async () => {
  const f = fixture(); f.job.scan_watermark = from + 3600;
  await refreshAffiliateRange({}, f.job, { ...f.options, fetchActions: async (params) => params.prevPageToken ? { actions: [], meta: {} }
    : { actions: [{ ...action('one'), status: 'pending' }], meta: { prevPageToken: 'last' } } });
  assert.equal(f.ranges[0][0].completed_at, null);
});

test('a successful action without a usable historical input price cannot seal a day', async () => {
  const f = fixture();
  await refreshAffiliateRange({}, f.job, { ...f.options, fetchActions: async (params) => params.prevPageToken ? { actions: [], meta: {} }
    : { actions: [{ ...action('one'), metadata: { swap: {} } }], meta: { prevPageToken: 'last' } } });
  assert.equal(f.ranges[0][0].completed_at, null);
});

test('exclusive Midgard lower bound still includes actions exactly at UTC midnight', async () => {
  const f = fixture(); const calls = [];
  await refreshAffiliateRange({}, f.job, { ...f.options, fetchActions: async (params) => {
    calls.push(params);
    return params.prevPageToken ? { actions: [], meta: {} }
      : { actions: Number(params.fromTimestamp) < from ? [action('boundary', from)] : [], meta: { prevPageToken: 'boundary-token' } };
  } });
  assert.equal(f.ranges[0][0].routeCount, 1);
  assert.equal(calls[0].fromTimestamp, String(from - 1));
  assert.equal(calls[1].timestamp, String(from + 86400));
});

test('a nonempty page with a missing continuation token cannot certify history', async () => {
  const f = fixture();
  await assert.rejects(refreshAffiliateRange({}, f.job, { ...f.options, fetchActions: async () => ({ actions: [action('one')], meta: {} }) }), /continuation token/);
  assert.equal(f.ranges.length, 0);
});

test('live-day pagination stays pinned to the captured source horizon across resumed pages', async () => {
  const f = fixture(); f.job.scan_watermark = from + 3600;
  const bounds = [];
  await refreshAffiliateRange({}, f.job, { ...f.options, fetchActions: async (params) => {
    bounds.push(Number(params.timestamp));
    return params.prevPageToken ? { actions: [], meta: {} }
      : { actions: [action('one')], meta: { prevPageToken: 'last' } };
  } });
  assert.deepEqual(bounds, [from + 3600, from + 3600]);
  assert.equal(f.ranges[0][0].completed_at, null);
  assert.equal(f.ranges[0][0].scanned_through, from + 3600);
});

test('incremental tail scan starts at max(scanned_through - 600, day_start) and clamps at earliest pending swap', async () => {
  const f = fixture();
  f.job.scan_watermark = from + 7200;
  f.job.scanned_through = from + 3600;
  const calls = [];
  await refreshAffiliateRange({}, f.job, {
    ...f.options,
    fetchActions: async (params) => {
      calls.push(params);
      return params.prevPageToken
        ? { actions: [], meta: {} }
        : {
            actions: [
              action('ok-tail', from + 5000),
              { ...action('pending-tail', from + 5400), status: 'pending' }
            ],
            meta: { prevPageToken: 'last' }
          };
    }
  });

  assert.equal(calls[0].fromTimestamp, String(from + 3600 - AFFILIATE_TAIL_OVERLAP_SECONDS - 1));
  assert.equal(f.ranges[0][0].pending, true);
  assert.equal(f.ranges[0][0].scanned_through, from + 5400);
  assert.equal(f.ranges[0][0].completed_at, null);
});

test('refreshAffiliateQueue enforces daily page budget, 2h lease, 60m refresh, and default 4-page cap', async () => {
  assert.equal(AFFILIATE_REFRESH_MS, 60 * 60_000);
  assert.equal(AFFILIATE_DEFAULT_MAX_PAGES, 4);
  assert.equal(AFFILIATE_DAILY_MAX_PAGES, 400);

  let queried = false;
  const exhausted = await refreshAffiliateQueue(
    { query: async () => { queried = true; return { rows: [] }; } },
    {
      nowMs: (from + 3600) * 1000,
      dailyMaxPages: 400,
      loadDailyBudget: async () => 400,
      saveDailyBudget: async () => { throw new Error('must not save when exhausted'); }
    }
  );
  assert.equal(queried, false);
  assert.equal(exhausted.budget_exhausted, true);
  assert.equal(exhausted.pages, 0);

  const sqlSeen = [];
  let savedBudget = null;
  let fetchCalls = 0;
  const client = {
    query: async (sql) => {
      sqlSeen.push(sql);
      if (sql.includes('from dynamic_fee_affiliate_sync')) {
        return fetchCalls === 0
          ? {
              rows: [{
                affiliate: 'ss',
                scan_from: from,
                scan_to: from + 86400,
                scan_watermark: from + 3600,
                source_base: 'test-provider',
                page_token: '',
                seen_tokens_json: []
              }]
            }
          : { rows: [] };
      }
      return { rows: [] };
    }
  };
  const run = await refreshAffiliateQueue(client, {
    nowMs: (from + 7200) * 1000,
    dailyMaxPages: 400,
    loadDailyBudget: async () => 398,
    saveDailyBudget: async (_client, _day, used) => { savedBudget = used; },
    savePage: async () => {},
    loadActions: async () => [],
    finishRange: async () => {},
    fetchActions: async () => {
      fetchCalls += 1;
      return { actions: [action(`p-${fetchCalls}`, from + 60 * fetchCalls)], meta: { prevPageToken: `tok-${fetchCalls}` } };
    }
  });
  assert.equal(run.pages, 2, 'remaining daily budget of 2 clamps the 4-page per-run budget');
  assert.equal(savedBudget, 400);
  assert.equal(run.budget_exhausted, true);
  assert.ok(sqlSeen.some((sql) => /interval '2 hours'/i.test(sql)));
});

test('refreshAffiliateQueue reuses shared Postgres midgard-health watermark across runs', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const todayStart = Math.floor(nowSec / 86400) * 86400;
  let healthCalls = 0;
  let syncCalls = 0;
  const cachedHealth = {
    database: true,
    inSync: true,
    lastAggregated: { height: 25_000_000, timestamp: nowSec - 10 }
  };
  const client = {
    query: async (sql, params) => {
      if (sql.includes('from source_observations') && params?.[0] === 'midgard-health:v1') {
        return {
          rows: [{
            namespace: 'midgard-health:v1',
            identity: params[1],
            payload_json: cachedHealth,
            source: 'midgard:health',
            observed_at: new Date(nowMs - 10_000).toISOString(),
            expires_at: new Date(nowMs + 120_000).toISOString(),
            completed_at: null,
            metadata_json: {}
          }]
        };
      }
      if (sql.includes('from dynamic_fee_affiliate_sync')) {
        syncCalls += 1;
        return syncCalls === 1
          ? {
              rows: [{
                affiliate: 'ss',
                requested_from: todayStart,
                requested_to: todayStart + 86400,
                scan_from: null,
                scan_to: null,
                page_token: '',
                seen_tokens_json: []
              }]
            }
          : { rows: [] };
      }
      if (sql.includes('generate_series')) {
        return { rows: [{ day: todayStart, scanned_through: null, pending: false }] };
      }
      return { rows: [] };
    }
  };

  const result = await refreshAffiliateQueue(client, {
    nowMs,
    loadDailyBudget: async () => 0,
    saveDailyBudget: async () => {},
    savePage: async () => {},
    loadActions: async () => [],
    finishRange: async () => {},
    fetchMidgard: async () => { healthCalls += 1; return cachedHealth; },
    fetchActions: async () => ({ actions: [], meta: {} })
  });

  assert.equal(healthCalls, 0, 'cached midgard-health:v1 observation avoids live /health call');
  assert.equal(result.errors.length, 0);
  assert.equal(result.pages, 1);
  assert.equal(result.ranges, 1);
});
