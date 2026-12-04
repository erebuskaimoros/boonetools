import test from 'node:test';
import assert from 'node:assert/strict';

import {
  claimBondHistoryRefresh,
  completeBondHistoryRefresh,
  enqueueBondHistoryRefresh,
  failBondHistoryRefresh
} from '../src/shared/bond-history-refresh-queue.js';
import { runBondHistoryRefreshQueue } from '../src/jobs/bond-history-refresh.js';

test('enqueueBondHistoryRefresh normalizes the queue identity', async () => {
  const calls = [];
  const row = {
    bond_address: 'thor1bond',
    scope: 'historical',
    status: 'pending'
  };
  const result = await enqueueBondHistoryRefresh({
    bondAddress: ' THOR1BOND ',
    scope: 'historical',
    includeBondTxs: true
  }, {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [row] };
    }
  });

  assert.equal(result, row);
  assert.deepEqual(calls[0].params, ['thor1bond', 'historical', true]);
  assert.match(calls[0].sql, /on conflict \(bond_address, scope\)/i);
  assert.match(calls[0].sql, /status in \('completed', 'failed'\) then 0/i);
  assert.match(calls[0].sql, /status = 'pending' then bond_history_refresh_queue\.available_at/i);
  assert.match(calls[0].sql, /excluded\.include_bond_txs\s+and not bond_history_refresh_queue\.include_bond_txs then now\(\)/i);
});

test('claimBondHistoryRefresh uses JavaScript-safe timestamp precision for its claim token', async () => {
  const calls = [];
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (/select bond_address/i.test(sql)) {
        return {
          rows: [{
            bond_address: 'thor1bond',
            scope: 'current',
            include_bond_txs: false,
            attempts: 0
          }]
        };
      }
      if (/update bond_history_refresh_queue/i.test(sql)) {
        return {
          rows: [{
            bond_address: 'thor1bond',
            scope: 'current',
            started_at: new Date('2026-07-24T02:05:10.960Z')
          }]
        };
      }
      return { rows: [] };
    },
    release() {}
  };

  const result = await claimBondHistoryRefresh({
    getClient: async () => client
  });

  assert.equal(result.bond_address, 'thor1bond');
  const claimSql = calls.find((sql) => /update bond_history_refresh_queue/i.test(sql));
  assert.match(claimSql, /started_at = date_trunc\('milliseconds', now\(\)\)/i);
  assert.match(claimSql, /requested_at::text as requested_at/i);
  assert.match(claimSql, /started_at::text as started_at/i);
});

test('runBondHistoryRefreshQueue processes a claimed job under its address lock', async () => {
  const completed = [];
  let claimed = false;
  const result = await runBondHistoryRefreshQueue({
    batchSize: 2,
    claim: async () => {
      if (claimed) return null;
      claimed = true;
      return {
        bond_address: 'thor1bond',
        scope: 'historical',
        include_bond_txs: true,
        attempts: 1,
        requested_at: '2026-07-17T12:00:00.000Z',
        started_at: '2026-07-17T12:00:01.000Z'
      };
    },
    withAdvisoryLock: async (key, callback) => {
      assert.equal(key, 'boonetools:bond-history:historical:thor1bond');
      return callback();
    },
    handleBondHistory: async (_request, url, opts) => {
      assert.equal(url.searchParams.get('refresh'), 'sync');
      assert.equal(url.searchParams.get('include_historical'), 'true');
      assert.equal(opts?.allowSync, true);
      return { status: 200, body: { total: 4, fetched: 2 } };
    },
    complete: async (job, response) => {
      completed.push({ job, response });
      return { ...job, status: 'completed' };
    },
    fail: async () => {
      throw new Error('Unexpected failure');
    }
  });

  assert.equal(result.claimed, 1);
  assert.equal(result.completed, 1);
  assert.deepEqual(completed[0].response, { status: 200, total: 4, fetched: 2, continuing: false });
});

test('failBondHistoryRefresh schedules bounded exponential retry', async () => {
  const calls = [];
  const result = await failBondHistoryRefresh({
    bond_address: 'thor1bond',
    scope: 'current',
    attempts: 2,
    requested_at: '2026-07-17T12:00:00.000Z',
    started_at: '2026-07-17T12:00:01.000Z'
  }, new Error('temporary failure'), {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ status: 'pending', attempts: 2 }] };
    }
  });

  assert.equal(result.status, 'pending');
  assert.equal(result.retry_delay_seconds, 60);
  assert.equal(calls[0].params[2], 'pending');
  assert.equal(calls[0].params[3], '60');
  assert.equal(calls[0].params[6], '2026-07-17T12:00:01.000Z');
  assert.match(calls[0].sql, /started_at = \$7::timestamptz/i);
});

test('completeBondHistoryRefresh requeues work requested after the active claim', async () => {
  const calls = [];
  const result = await completeBondHistoryRefresh({
    bond_address: 'thor1bond',
    scope: 'historical',
    requested_at: '2026-07-17T12:00:00.000Z',
    started_at: '2026-07-17T12:00:01.000Z'
  }, {}, {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ status: 'pending', attempts: 0 }] };
    }
  });

  assert.equal(result.status, 'pending');
  assert.match(calls[0].sql, /requested_at > \$3::timestamptz/i);
  assert.match(calls[0].sql, /started_at = \$4::timestamptz/i);
  assert.equal(calls[0].params[3], '2026-07-17T12:00:01.000Z');
});

test('runBondHistoryRefreshQueue retries stale partial success responses', async () => {
  let claimed = false;
  const failed = [];
  const result = await runBondHistoryRefreshQueue({
    claim: async () => {
      if (claimed) return null;
      claimed = true;
      return {
        bond_address: 'thor1bond',
        scope: 'current',
        attempts: 1,
        requested_at: '2026-07-17T12:00:00.000Z',
        started_at: '2026-07-17T12:00:01.000Z'
      };
    },
    withAdvisoryLock: async (_key, callback) => callback(),
    handleBondHistory: async () => ({
      status: 200,
      body: { stale: true, warning: 'provider unavailable' }
    }),
    complete: async () => { throw new Error('partial response must not complete'); },
    fail: async (job, error) => {
      failed.push({ job, error });
      return { ...job, status: 'pending' };
    }
  });

  assert.equal(result.completed, 0);
  assert.equal(result.failed, 1);
  assert.match(failed[0].error.message, /provider unavailable/);
});

test('a bounded operator-fee backfill continues without consuming failure attempts', async () => {
  const result = await completeBondHistoryRefresh({ bond_address: 'thor1bond', scope: 'current',
    requested_at: '2026-10-21T00:00:00Z', started_at: '2026-10-21T00:01:00Z' }, { continuing: true }, {
    query: async (sql, params) => {
      assert.equal(params[4], true);
      assert.match(sql, /when requested_at > \$3::timestamptz or \$5::boolean then 'pending'/);
      assert.match(sql, /attempts = 0/);
      return { rows: [{ status: 'pending', attempts: 0 }] };
    }
  });
  assert.equal(result.status, 'pending');
  assert.equal(result.attempts, 0);
});

test('runBondHistoryRefreshQueue treats 404 as terminal completed and requeues churn_backfill_pending', async () => {
  const jobs = [
    { bond_address: 'thor1empty', scope: 'current', attempts: 1, requested_at: '2026-10-21T00:00:00Z', started_at: '2026-10-21T00:01:00Z' },
    { bond_address: 'thor1many', scope: 'historical', attempts: 1, requested_at: '2026-10-21T00:00:00Z', started_at: '2026-10-21T00:01:00Z' }
  ];
  const completions = [];
  const result = await runBondHistoryRefreshQueue({
    batchSize: 2,
    claim: async () => jobs.shift() || null,
    withAdvisoryLock: async (_key, cb) => cb(),
    handleBondHistory: async (_req, url, opts) => {
      assert.equal(opts?.allowSync, true);
      if (url.searchParams.get('bond_address') === 'thor1empty') {
        return { status: 404, body: { error: 'No active bonds found for this address' } };
      }
      return { status: 200, body: { total: 20, fetched: 20, churn_backfill_pending: true } };
    },
    complete: async (job, outcome) => {
      completions.push({ address: job.bond_address, outcome });
      return { ...job, status: outcome.continuing ? 'pending' : 'completed' };
    },
    fail: async () => { throw new Error('404 and continuing passes must not fail'); }
  });

  assert.equal(result.ok, true);
  assert.equal(result.completed, 1);
  assert.equal(result.requeued, 1);
  assert.equal(result.failed, 0);
  assert.deepEqual(completions[0], {
    address: 'thor1empty',
    outcome: { status: 404, total: 0, fetched: 0, continuing: false }
  });
  assert.deepEqual(completions[1], {
    address: 'thor1many',
    outcome: { status: 200, total: 20, fetched: 20, continuing: true }
  });
});
