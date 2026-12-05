import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RAPID_SWAPS_FLASH_MS,
  RAPID_SWAPS_PREVIEW_LIMIT,
  addRapidSwapPreview,
  createRapidSwapsLiveState,
  isDefaultRapidSwapsTableView,
  isRapidSwapFlashing,
  pruneRapidSwapFlashes,
  reconcileRapidSwapsSnapshot,
  selectRapidSwapsTableRows
} from '../src/lib/rapid-swaps/live.js';

function makeSwap(txId, overrides = {}) {
  return {
    tx_id: txId,
    action_height: 28_900_000,
    action_date: '2026-12-05T12:00:00.000Z',
    observed_at: '2026-12-05T12:00:05.000Z',
    source_asset: 'BTC.BTC',
    target_asset: 'ETH.ETH',
    leg_volume_usd: 1_500,
    comparable_volume_usd: 1_500,
    streaming_quantity: 6,
    streaming_count: 6,
    blocks_used: 2,
    affiliate: 'dx',
    ...overrides
  };
}

test('rapid-swaps live buffer deduplicates tx_id, caps at 50, and ignores already-known snapshot tx_ids (H6)', () => {
  const t0 = Date.parse('2026-12-05T12:00:10.000Z');
  let state = createRapidSwapsLiveState();

  // Reconcile initial snapshot containing TX_EXISTING
  state = reconcileRapidSwapsSnapshot(state, {
    model_revision: '100#rev1',
    as_of: '2026-12-05T12:00:00.000Z',
    all_swaps: [makeSwap('TX_EXISTING')],
    latest_20: [makeSwap('TX_EXISTING')]
  }, { nowMs: t0 });

  // Preview for an already-known authoritative tx_id is ignored
  const afterKnown = addRapidSwapPreview(state, { height: 100, swap: makeSwap('tx_existing') }, { nowMs: t0 });
  assert.equal(afterKnown, state);
  assert.equal(afterKnown.previews.length, 0);

  // Repeated preview for the same new tx_id (case-insensitive) deduplicates without double-counting
  state = addRapidSwapPreview(state, {
    height: 101,
    swap: makeSwap('tx_new_1', { leg_volume_usd: 1000, action_date: '2026-12-05T12:00:06.000Z' })
  }, { nowMs: t0 });
  state = addRapidSwapPreview(state, {
    height: 101,
    swap: makeSwap('TX_NEW_1', { leg_volume_usd: 1200, action_date: '2026-12-05T12:00:06.000Z' })
  }, { nowMs: t0 + 100 });
  assert.equal(state.previews.length, 1);
  assert.equal(state.previews[0].tx_id, 'TX_NEW_1');
  assert.equal(state.previews[0].leg_volume_usd, 1200);
  assert.equal(state.previews[0]._preview, true);

  // Cap preview buffer strictly at 50 swaps
  for (let i = 0; i < 65; i += 1) {
    state = addRapidSwapPreview(state, {
      height: 102 + i,
      swap: makeSwap(`TX_BURST_${i}`, {
        action_date: new Date(t0 + (i * 1000)).toISOString(),
        observed_at: new Date(t0 + (i * 1000)).toISOString()
      })
    }, { nowMs: t0 + (i * 1000) });
  }
  assert.equal(state.previews.length, RAPID_SWAPS_PREVIEW_LIMIT);
  assert.equal(state.previews[0].tx_id, 'TX_BURST_64');
});

test('reconcileRapidSwapsSnapshot prunes previews matched by tx_id or superseded by advanced model_revision', () => {
  const t0 = Date.parse('2026-12-05T12:00:10.000Z');
  let state = reconcileRapidSwapsSnapshot(createRapidSwapsLiveState(), {
    model_revision: '100#rev1',
    as_of: '2026-12-05T12:00:00.000Z',
    all_swaps: [],
    latest_20: []
  }, { nowMs: t0 });

  state = addRapidSwapPreview(state, makeSwap('TX_A', { observed_at: '2026-12-05T12:00:05.000Z' }), { nowMs: t0 });
  state = addRapidSwapPreview(state, makeSwap('TX_B', { observed_at: '2026-12-05T12:00:08.000Z' }), { nowMs: t0 });
  state = addRapidSwapPreview(state, makeSwap('TX_C', { observed_at: '2026-12-05T12:00:18.000Z' }), { nowMs: t0 });
  assert.equal(state.previews.length, 3);

  // Same revision containing TX_A prunes TX_A while retaining TX_B and TX_C
  state = reconcileRapidSwapsSnapshot(state, {
    model_revision: '100#rev1',
    as_of: '2026-12-05T12:00:00.000Z',
    all_swaps: [makeSwap('TX_A')],
    latest_20: [makeSwap('TX_A')]
  }, { nowMs: t0 + 500 });
  assert.deepEqual(state.previews.map((row) => row.tx_id).sort(), ['TX_B', 'TX_C']);
  // Flash remains active for TX_A during the 2.5s window even after promotion
  assert.equal(isRapidSwapFlashing(state, 'TX_A', t0 + 500), true);

  // Advanced model_revision at as_of=12:00:15Z prunes TX_B (observed <= as_of) while keeping in-flight TX_C (observed > as_of)
  state = reconcileRapidSwapsSnapshot(state, {
    model_revision: '102#rev2',
    as_of: '2026-12-05T12:00:15.000Z',
    all_swaps: [makeSwap('TX_A')],
    latest_20: [makeSwap('TX_A')]
  }, { nowMs: t0 + 1_000 });
  assert.deepEqual(state.previews.map((row) => row.tx_id), ['TX_C']);
  assert.equal(state.knownRevision, '102#rev2');

  // Flash expires cleanly after 2.5s
  assert.equal(isRapidSwapFlashing(state, 'TX_A', t0 + RAPID_SWAPS_FLASH_MS + 1), false);
  const pruned = pruneRapidSwapFlashes(state, t0 + RAPID_SWAPS_FLASH_MS + 1);
  assert.deepEqual(pruned.flashedUntilByTxId, {});
});

test('selectRapidSwapsTableRows prepends on page-1 default view and anchors table with +N pill when filtered/sorted/paginated', () => {
  const t0 = Date.parse('2026-12-05T12:00:10.000Z');
  const serverRows = [
    makeSwap('TX_SRV_1', { action_date: '2026-12-05T11:59:00.000Z' }),
    makeSwap('TX_SRV_2', { action_date: '2026-12-05T11:58:00.000Z' })
  ];
  let state = reconcileRapidSwapsSnapshot(createRapidSwapsLiveState(), {
    model_revision: '100#rev1',
    as_of: '2026-12-05T11:59:30.000Z',
    all_swaps: serverRows,
    latest_20: serverRows
  }, { nowMs: t0 });
  state = addRapidSwapPreview(state, makeSwap('TX_LIVE_1', { action_date: '2026-12-05T12:00:05.000Z' }), { nowMs: t0 });
  state = addRapidSwapPreview(state, makeSwap('TX_LIVE_2', { action_date: '2026-12-05T12:00:08.000Z' }), { nowMs: t0 });

  const defaultOpts = {
    currentPage: 1,
    sortColumn: 'date',
    sortAsc: false,
    filterPath: '',
    filterMinUsd: '',
    filterMinSubs: '',
    pageSize: 3
  };
  assert.equal(isDefaultRapidSwapsTableView(defaultOpts), true);

  // Page 1 default date-desc unfiltered -> prepends previews smoothly up to pageSize
  const liveView = selectRapidSwapsTableRows(serverRows, state, defaultOpts);
  assert.equal(liveView.mode, 'live-prepend');
  assert.equal(liveView.pendingPreviewCount, 0);
  assert.equal(liveView.prependedCount, 2);
  assert.deepEqual(liveView.rows.map((row) => row.tx_id), ['TX_LIVE_2', 'TX_LIVE_1', 'TX_SRV_1']);

  // Page 2 -> keeps table completely stable and surfaces +2 pill
  const page2View = selectRapidSwapsTableRows(serverRows, state, { ...defaultOpts, currentPage: 2 });
  assert.equal(page2View.mode, 'anchored');
  assert.equal(page2View.pendingPreviewCount, 2);
  assert.deepEqual(page2View.rows.map((row) => row.tx_id), ['TX_SRV_1', 'TX_SRV_2']);

  // Filtered by path -> anchored with +2 pill
  const filteredView = selectRapidSwapsTableRows(serverRows, state, { ...defaultOpts, filterPath: 'BTC' });
  assert.equal(filteredView.mode, 'anchored');
  assert.equal(filteredView.pendingPreviewCount, 2);
  assert.deepEqual(filteredView.rows, serverRows);

  // Sorted by USD -> anchored with +2 pill
  const sortedView = selectRapidSwapsTableRows(serverRows, state, { ...defaultOpts, sortColumn: 'usd' });
  assert.equal(sortedView.mode, 'anchored');
  assert.equal(sortedView.pendingPreviewCount, 2);
  assert.deepEqual(sortedView.rows, serverRows);

  // Ascending date -> anchored with +2 pill
  const ascView = selectRapidSwapsTableRows(serverRows, state, { ...defaultOpts, sortAsc: true });
  assert.equal(ascView.mode, 'anchored');
  assert.equal(ascView.pendingPreviewCount, 2);
});
