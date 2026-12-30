import assert from 'node:assert/strict';
import test from 'node:test';

import { formatChurnCountdown, getChurnDisplayState } from '../src/lib/status/churn-countdown.js';
import {
  CHURN_PREVIEW_SCENARIOS,
  buildChurnPreviewScenario,
  getChurnPreviewModel
} from '../src/lib/status/churn-preview.js';

test('next-churn countdown keeps seconds visible across multi-day ETAs', () => {
  const now = Date.UTC(2026, 7, 31, 12);
  assert.equal(formatChurnCountdown({
    nextChurnTimestampMs: now + (((2 * 86_400) + 3_661) * 1_000)
  }, now), '2d 01:01:01');
});

test('next-churn countdown communicates states that cannot count down', () => {
  const now = Date.UTC(2026, 7, 31, 12);
  const target = { nextChurnTimestampMs: now + 60_000 };

  assert.equal(formatChurnCountdown(target, now, { consensusStalled: true }), 'BLOCKED');
  assert.equal(formatChurnCountdown({ ...target, isInProgress: true }, now), 'IN PROGRESS');
  assert.equal(formatChurnCountdown({ ...target, isPaused: true }, now), 'PAUSED');
  assert.equal(formatChurnCountdown({ nextChurnTimestampMs: now - 1 }, now), 'DUE NOW');
  assert.equal(formatChurnCountdown({}, now), '-');
});

test('halted churn takes precedence over in-progress migration or keygen evidence', () => {
  assert.equal(formatChurnCountdown({ isPaused: true, isInProgress: true, mimirValue: 1 }), 'PAUSED');
  assert.equal(getChurnDisplayState({ isPaused: true, isInProgress: true, mimirValue: 1 }), 'PAUSED');
});

test('churn status presentation preserves consensus blocking and ordinary active churn', () => {
  assert.equal(getChurnDisplayState({ isPaused: true, isInProgress: true }, { consensusStalled: true }), 'BLOCKED');
  assert.equal(formatChurnCountdown({ isPaused: true, isInProgress: true }, Date.now(), { consensusStalled: true }), 'BLOCKED');
  assert.equal(getChurnDisplayState({ isInProgress: true }), 'CHURNING');
  assert.equal(getChurnDisplayState({}), 'ACTIVE');
});

test('Thorfolio churn timing comes from live status with the observed block average', async () => {
  const { churnStateFromStatusLive } = await import('../src/lib/utils/nodes.js');
  const lastChurnMs = Date.parse('2026-10-11T12:00:00Z');
  const live = { network: { height: 28_215_000, consensus: { last_block_at: new Date(lastChurnMs + 10_000 * 6_200).toISOString() } },
    churn: { isPaused: false, estimated: false, lastChurnHeight: 28_205_000, lastChurnTimestampMs: lastChurnMs,
      nextChurnHeight: 28_248_200, churnIntervalBlocks: 43_200 } };
  const state = churnStateFromStatusLive({ data: live });
  assert.equal(state.secondsPerBlock, 6.2);
  assert.equal(state.currentHeight, 28_215_000);
  assert.equal(state.blocksRemaining, 33_200);
  assert.equal(state.nextChurnTimestamp, lastChurnMs / 1000 + 43_200 * 6.2);
  // Paused status-live payloads omit nextChurnHeight; derive the scheduled target from churnIntervalBlocks.
  const haltedLive = {
    network: { height: 28_300_000, consensus: { last_block_at: new Date(lastChurnMs + 95_000 * 6_000).toISOString() } },
    churn: { isPaused: true, estimated: false, lastChurnHeight: 28_205_000, lastChurnTimestampMs: lastChurnMs,
      nextChurnHeight: 0, churnIntervalBlocks: 43_200 }
  };
  const haltedState = churnStateFromStatusLive({ data: haltedLive });
  assert.equal(haltedState.isHalted, true);
  assert.equal(haltedState.nextChurnHeight, 28_248_200);
  assert.equal(haltedState.nextChurnTimestamp, lastChurnMs / 1000 + 43_200 * 6);
  // Estimated or incomplete churn data falls back to direct provider reads.
  assert.equal(churnStateFromStatusLive({ ...live, churn: { ...live.churn, estimated: true } }), null);
  assert.equal(churnStateFromStatusLive({ ...live, network: { height: 28_205_000 } }), null);
});

test('dev churn preview scenarios exercise every real churn stage through buildChurnTrackerModel', () => {
  const nowMs = Date.UTC(2026, 11, 13, 18, 0, 0);
  assert.deepEqual([...CHURN_PREVIEW_SCENARIOS], [
    'keygen-signing',
    'keygen-retrying',
    'keygen-blamed',
    'keygen-xmr',
    'migrating',
    'migrating-confirming',
    'migrating-gas-hold',
    'migrating-halt',
    'idle'
  ]);

  const confirming = buildChurnPreviewScenario('migrating-confirming', nowMs);
  assert.equal(confirming.active, true);
  assert.equal(confirming.stage, 'MIGRATING');
  assert.equal(confirming.migration.uncredited_migrate_count, 3);
  assert.equal(confirming.migration.chains[0].chain, 'BTC');
  assert.ok(confirming.migration.chains[0].progress_pct < 1);

  const signing = buildChurnPreviewScenario('keygen-signing', nowMs);
  assert.equal(signing.active, true);
  assert.equal(signing.stage, 'KEYGEN');
  assert.equal(signing.substage, 'KEYGEN_SIGNING');
  assert.equal(signing.keygen.completed_vaults, 2);
  assert.equal(signing.keygen.expected_vaults, 5);
  assert.ok(signing.keygen.expiry_eta_ms > nowMs);
  assert.ok(signing.keygen.keygen_retry_eta_ms > nowMs);

  const retrying = buildChurnPreviewScenario('keygen-retrying', nowMs);
  assert.equal(retrying.active, true);
  assert.equal(retrying.stage, 'KEYGEN');
  assert.equal(retrying.substage, 'KEYGEN_RETRYING');
  assert.equal(retrying.keygen.completed_vaults, 3);
  assert.equal(retrying.keygen.expected_vaults, 5);
  assert.equal(retrying.keygen.missing_nodes.length, 38);
  assert.equal(retrying.keygen.missing_nodes.filter((n) => n.status === 'Ready').length, 2);
  assert.equal(retrying.validators.entering.length, 7);
  assert.equal(retrying.validators.leaving.length, 6);
  assert.equal(retrying.validators.leaving.find((n) => n.reason === 'score')?.leave_score, 486_192_637);

  const blamed = buildChurnPreviewScenario('keygen-blamed', nowMs);
  assert.equal(blamed.active, true);
  assert.equal(blamed.stage, 'KEYGEN');
  assert.equal(blamed.substage, 'KEYGEN_BLAMED');
  assert.equal(blamed.keygen.failures.length, 1);
  assert.equal(blamed.keygen.failures[0].is_unicast, true);
  assert.equal(blamed.keygen.failures[0].blamed_nodes.length, 3);

  const xmr = buildChurnPreviewScenario('keygen-xmr', nowMs);
  assert.equal(xmr.active, true);
  assert.equal(xmr.stage, 'KEYGEN');
  assert.equal(xmr.keygen.expected_xmr_vault, true);
  assert.equal(xmr.keygen.expected_vaults, 6);
  assert.ok(xmr.keygen.vaults.some((v) => v.family === 'xmr' && v.status === 'InitVault'));

  const migrating = buildChurnPreviewScenario('migrating', nowMs);
  assert.equal(migrating.active, true);
  assert.equal(migrating.stage, 'MIGRATING');
  assert.equal(migrating.substage, 'MIGRATING_ROUNDS');
  assert.equal(migrating.migration.progress_basis, 'origin_vaults');
  assert.equal(migrating.migration.pending_migrate_count, 5);
  assert.ok(migrating.migration.next_round_eta_ms > nowMs);
  assert.equal(migrating.validators.entering.length, 7);
  assert.equal(migrating.validators.leaving.length, 6);

  const gasHold = buildChurnPreviewScenario('migrating-gas-hold', nowMs);
  assert.equal(gasHold.active, true);
  assert.equal(gasHold.stage, 'MIGRATING');
  assert.equal(gasHold.substage, 'MIGRATING_GAS_HOLD');
  assert.ok(gasHold.migration.chains.some((c) => c.gas_hold));
  assert.ok(gasHold.migration.retiring_vaults.some((v) => v.sub_dust_only));
  assert.ok(gasHold.migration.retiring_vaults.some((v) => v.has_deficit));

  const halt = buildChurnPreviewScenario('migrating-halt', nowMs);
  assert.equal(halt.active, true);
  assert.equal(halt.stage, 'MIGRATING');
  assert.equal(halt.halt_churning, true);
  assert.ok(halt.migration.chains.some((c) => c.chain === 'ETH' && c.signing_halted));
  assert.ok(halt.migration.chains.some((c) => c.chain === 'BTC' && c.signing_halted));
  assert.ok(halt.migration.chains.some((c) => c.chain === 'LTC' && c.stalled));

  const idle = buildChurnPreviewScenario('idle', nowMs);
  assert.equal(idle.active, false);
  assert.equal(idle.stage, 'IDLE');

  assert.equal(buildChurnPreviewScenario('does-not-exist', nowMs), null);

  // Default anchor uses live Date.now() so dev preview countdowns tick every second.
  const beforeLive = Date.now();
  const liveAnchored = getChurnPreviewModel('keygen-retrying');
  const afterLive = Date.now();
  assert.ok(liveAnchored.anchor_time_ms >= beforeLive && liveAnchored.anchor_time_ms <= afterLive);
  assert.ok(liveAnchored.keygen.keygen_retry_eta_ms > afterLive);
});
