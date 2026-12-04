import test from 'node:test';
import assert from 'node:assert/strict';

import { computeLeaderboardRows } from '../src/shared/leaderboard.js';

process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:1/test';
const { handleNodeopLeaderboard } = await import('../src/handlers/nodeop-leaderboard.js');
const { runNodeopScheduler } = await import('../src/jobs/nodeop-scheduler.js');

test('computeLeaderboardRows ranks nodes by total slash delta ascending', () => {
  const result = computeLeaderboardRows({
    churnHeights: [300, 200, 100],
    snapshotsByHeight: {
      200: [
        { node_address: 'thor-node-a', slash_points: 10, status: 'Active' },
        { node_address: 'thor-node-b', slash_points: 20, status: 'Active' }
      ],
      100: [
        { node_address: 'thor-node-a', slash_points: 5, status: 'Active' },
        { node_address: 'thor-node-b', slash_points: 18, status: 'Active' }
      ]
    },
    endSnapshotsByHeight: {
      300: [
        { node_address: 'thor-node-a', slash_points: 12, status: 'Active' },
        { node_address: 'thor-node-b', slash_points: 25, status: 'Active' }
      ],
      200: [
        { node_address: 'thor-node-a', slash_points: 10, status: 'Active' },
        { node_address: 'thor-node-b', slash_points: 20, status: 'Active' }
      ]
    },
    minParticipation: 1,
    maxWindows: 10
  });

  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].node_address, 'thor-node-a');
  assert.equal(result.rows[0].total, 7);
  assert.equal(result.rows[1].node_address, 'thor-node-b');
  assert.equal(result.rows[1].total, 7);
});

test('handleNodeopLeaderboard reads nodes from thornode-core snapshot and returns 503 when warming up', async () => {
  const fakeQuery = async (sql) => {
    if (sql.includes('from nodeop_leaderboard_latest')) {
      return {
        rows: [{
          node_address: 'thor1nodea',
          as_of: '2026-10-20T00:00:00.000Z',
          computed_windows: 2,
          per_window: [5, 7]
        }]
      };
    }
    if (sql.includes('from nodeop_churn_events')) {
      return { rows: [{ height: 300 }, { height: 200 }] };
    }
    if (sql.includes('from nodeop_boundary_snapshots')) {
      return {
        rows: [{ height: 300, node_address: 'thor1nodea', slash_points: 10, status: 'Active' }]
      };
    }
    return { rows: [] };
  };

  const url = new URL('http://127.0.0.1/nodeop-leaderboard?windows=2&min_participation=1');
  const warming = await handleNodeopLeaderboard({}, url, {
    query: fakeQuery,
    getCoreSnapshot: async () => null
  });
  assert.equal(warming.status, 503);

  const ok = await handleNodeopLeaderboard({}, url, {
    query: fakeQuery,
    getCoreSnapshot: async () => ({
      payload: {
        nodes: [{
          node_address: 'thor1nodea',
          node_operator_address: 'thor1op',
          slash_points: 14,
          status: 'Active'
        }]
      }
    })
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.rows.length, 1);
  assert.equal(ok.body.rows[0].node_address, 'thor1nodea');
  assert.deepEqual(ok.body.rows[0].per_window, [4, 5, 7]);
  assert.equal(ok.body.rows[0].total, 16);
});

test('runNodeopScheduler skips cleanly when disabled by default', async () => {
  const result = await runNodeopScheduler();
  assert.deepEqual(result, { ok: true, skipped: true, reason: 'disabled' });
});
