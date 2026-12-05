import test from 'node:test';
import assert from 'node:assert/strict';

import {
  APP_LAYER_BASE_FEES_MODEL,
  APP_LAYER_EARNINGS_MODEL,
  APP_LAYER_LIVE_MODELS,
  APP_LAYER_LIVE_STATE_MODEL,
  APP_LAYER_RESERVE_PAYMENTS_MODEL,
  createAppLayerLiveCoordinator,
  formatSpotPreviewBannerLabel,
  formatStreamStatusBadge,
  mergeAppLayerPreview,
  normalizeAppLayerPreview,
  pruneSupersededAppLayerPreviews
} from '../src/lib/app-layer/live.js';

test('app-layer live preview normalization keeps spot estimates separate and marks missing/invalid prices as USD PENDING (H8)', () => {
  const validPreview = normalizeAppLayerPreview(
    {
      height: 28965600,
      kind: 'reserve_payment',
      block_time: '2026-12-05T17:20:06.000Z',
      spot_rune_price_usd: 1.85,
      spot_price_as_of: '2026-12-05T17:19:45.000Z',
      summary: {
        event_count: 2,
        reserve_event_count: 1,
        pol_event_count: 1,
        amount_rune: 150,
        reserve_rune: 100,
        pol_rune: 50
      }
    },
    {
      revisions: { reservePayments: '2026-12-05T17:15:00.000Z#28965500#aaa' },
      receivedAt: 1000,
      seq: 1
    }
  );

  assert.equal(validPreview.kind, 'reserve_payment');
  assert.equal(validPreview.amountRune, 150);
  assert.equal(validPreview.spotRunePriceUsd, 1.85);
  assert.equal(validPreview.spotUsdEstimate, 277.5);
  assert.equal(validPreview.usdPending, false);
  assert.equal(
    formatSpotPreviewBannerLabel([validPreview], { timeZone: 'UTC' }),
    'RECENT · SPOT EST. @ 17:19'
  );

  // Zero, negative, or missing spot prices MUST preserve null USD (USD PENDING).
  for (const invalidPrice of [null, undefined, 0, -2.5, 'not-a-number']) {
    const pendingPreview = normalizeAppLayerPreview(
      {
        height: 28965605,
        kind: 'base_fee',
        block_time: '2026-12-05T17:21:00.000Z',
        spot_rune_price_usd: invalidPrice,
        spot_price_as_of: '2026-12-05T17:20:50.000Z',
        summary: { event_count: 1, liquidity_fee_rune: 4.25, pools: ['BTC.BTC'] }
      },
      { receivedAt: 2000, seq: 2 }
    );
    assert.equal(pendingPreview.amountRune, 4.25);
    assert.equal(pendingPreview.spotRunePriceUsd, null);
    assert.equal(pendingPreview.spotPriceAsOf, null);
    assert.equal(pendingPreview.spotUsdEstimate, null);
    assert.equal(pendingPreview.usdPending, true);
  }
});

test('authoritative model revision supersedes spot previews atomically even at the exact same latestHeight (H8)', () => {
  const baseline = {
    reservePayments: '2026-12-05T17:20:00.000Z#28965600#unpriced',
    baseFees: '2026-12-05T17:20:00.000Z#28965600#unpriced'
  };

  let previews = [];
  previews = mergeAppLayerPreview(
    previews,
    {
      height: 28965600,
      kind: 'reserve_payment',
      block_time: '2026-12-05T17:20:06.000Z',
      spot_rune_price_usd: 1.85,
      spot_price_as_of: '2026-12-05T17:19:45.000Z',
      summary: { event_count: 1, amount_rune: 100 }
    },
    { revisions: baseline, latestHeights: { reservePayments: 28965600 }, receivedAt: 1000, seq: 1 }
  );
  previews = mergeAppLayerPreview(
    previews,
    {
      height: 28965600,
      kind: 'base_fee',
      block_time: '2026-12-05T17:20:06.000Z',
      spot_rune_price_usd: 1.85,
      spot_price_as_of: '2026-12-05T17:19:45.000Z',
      summary: { event_count: 1, liquidity_fee_rune: 2.5 }
    },
    { revisions: baseline, latestHeights: { baseFees: 28965600 }, receivedAt: 1001, seq: 2 }
  );
  assert.equal(previews.length, 2);

  // Unchanged revision at the same height MUST NOT prematurely drop previews.
  const unchanged = pruneSupersededAppLayerPreviews(previews, {
    modelKey: APP_LAYER_RESERVE_PAYMENTS_MODEL,
    revision: baseline.reservePayments,
    latestHeight: 28965600
  });
  assert.equal(unchanged.length, 2);

  // New authoritative reserve-payments revision at the SAME latestHeight clears reserve_payment preview only.
  const afterReservePrice = pruneSupersededAppLayerPreviews(unchanged, {
    modelKey: APP_LAYER_RESERVE_PAYMENTS_MODEL,
    revision: '2026-12-05T17:25:00.000Z#28965600#priced',
    latestHeight: 28965600
  });
  assert.equal(afterReservePrice.length, 1);
  assert.equal(afterReservePrice[0].kind, 'base_fee');

  // New authoritative base-fees revision at the SAME latestHeight clears base_fee preview atomically.
  const afterBaseFeePrice = pruneSupersededAppLayerPreviews(afterReservePrice, {
    modelKey: APP_LAYER_BASE_FEES_MODEL,
    revision: '2026-12-05T17:25:00.000Z#28965600#priced',
    latestHeight: 28965600
  });
  assert.equal(afterBaseFeePrice.length, 0);
});

test('createAppLayerLiveCoordinator subscribes to canonical v3/v1 models, triggers no-cache refetches, guards generations, and separates stream vs model state (H3, H8)', async () => {
  let capturedSubOptions = null;
  let streamClosed = false;
  const calls = {
    liveState: [],
    earnings: [],
    reservePayments: [],
    baseFees: []
  };
  const states = [];

  const coordinator = createAppLayerLiveCoordinator({
    subscribeLiveStream: (opts) => {
      capturedSubOptions = opts;
      return {
        getState: () => ({
          status: 'live',
          generationId: 'gen-1',
          headHeight: 28965600,
          enabledModels: [...APP_LAYER_LIVE_MODELS],
          liveHintsEnabled: true,
          lastEventAt: 1000
        }),
        close() {
          streamClosed = true;
        }
      };
    },
    refreshLiveState: async (opts) => {
      calls.liveState.push(opts);
    },
    refreshEarnings: async (opts) => {
      calls.earnings.push(opts);
    },
    refreshReservePayments: async (opts) => {
      calls.reservePayments.push(opts);
    },
    refreshBaseFees: async (opts) => {
      calls.baseFees.push(opts);
    },
    onStateChange: (snapshot) => {
      states.push(snapshot);
    }
  });

  coordinator.start();

  // Verify exact canonical models subscribed (H3).
  assert.deepEqual(capturedSubOptions.models, [
    APP_LAYER_LIVE_STATE_MODEL,
    APP_LAYER_EARNINGS_MODEL
  ]);
  assert.deepEqual(capturedSubOptions.models, [
    'app-layer-live-state:v3',
    'app-layer-base-layer-earnings:v1'
  ]);

  // Verify stream status badge helper separates SSE state from authoritative model state.
  assert.deepEqual(formatStreamStatusBadge(coordinator.getState().streamState), {
    tone: 'ok',
    label: 'SSE LIVE'
  });
  assert.deepEqual(formatStreamStatusBadge({ status: 'reconnecting' }), {
    tone: 'warn',
    label: 'SSE RECONNECTING'
  });
  assert.deepEqual(formatStreamStatusBadge({ status: 'closed' }), {
    tone: 'idle',
    label: 'POLLING'
  });

  // Generation guard: an older in-flight request must NEVER overwrite a newer one!
  const olderGen = coordinator.beginLaneRequest('liveState');
  const newerGen = coordinator.beginLaneRequest('liveState');
  assert.equal(coordinator.isCurrentLaneRequest('liveState', olderGen), false);
  assert.equal(coordinator.isCurrentLaneRequest('liveState', newerGen), true);
  assert.equal(
    coordinator.commitAuthoritative(
      APP_LAYER_LIVE_STATE_MODEL,
      { model_revision: 'rev-live-new', as_of: '2026-12-05T17:21:00.000Z' },
      { generation: newerGen }
    ),
    true
  );
  assert.equal(
    coordinator.commitAuthoritative(
      APP_LAYER_LIVE_STATE_MODEL,
      { model_revision: 'rev-live-old', as_of: '2026-12-05T17:19:00.000Z' },
      { generation: olderGen }
    ),
    false
  );
  assert.equal(coordinator.getState().revisions.liveState, 'rev-live-new');

  // Seed initial reserve-payments revision, then receive a live preview.
  coordinator.commitAuthoritative(APP_LAYER_RESERVE_PAYMENTS_MODEL, {
    model_revision: 'rev-res-1',
    meta: { latestHeight: 28965600, updatedAt: '2026-12-05T17:20:00.000Z' }
  });
  capturedSubOptions.onAppLayerPreview({
    height: 28965605,
    kind: 'reserve_payment',
    block_time: '2026-12-05T17:21:06.000Z',
    spot_rune_price_usd: 1.9,
    spot_price_as_of: '2026-12-05T17:21:00.000Z',
    summary: { event_count: 1, amount_rune: 50, events: [{ event_key: 'evt-1', amount_rune: 50 }] }
  });
  assert.equal(coordinator.getState().spotPreviews.length, 1);

  // Receiving duplicate preview deduplicates instead of doubling.
  capturedSubOptions.onAppLayerPreview({
    height: 28965605,
    kind: 'reserve_payment',
    block_time: '2026-12-05T17:21:06.000Z',
    spot_rune_price_usd: 1.9,
    spot_price_as_of: '2026-12-05T17:21:00.000Z',
    summary: { event_count: 1, amount_rune: 50, events: [{ event_key: 'evt-1', amount_rune: 50 }] }
  });
  assert.equal(coordinator.getState().spotPreviews.length, 1);

  // model_ready for app-layer-live-state:v3 triggers silent cache:'no-cache' (forceRefresh: true)
  // refetches for liveState, earnings (when earningsUpdated), and pending reservePayments preview.
  capturedSubOptions.onModelReady({
    model: APP_LAYER_LIVE_STATE_MODEL,
    revision: 'rev-live-2',
    height: 28965605,
    meta: { earningsUpdated: true }
  });
  assert.deepEqual(calls.liveState, [{ silent: true, forceRefresh: true }]);
  assert.deepEqual(calls.earnings, [{ silent: true, forceRefresh: true }]);
  assert.deepEqual(calls.reservePayments, [{ silent: true, forceRefresh: true }]);
  assert.deepEqual(calls.baseFees, []);

  // Same revision model_ready is ignored (no redundant fetch).
  capturedSubOptions.onModelReady({
    model: APP_LAYER_LIVE_STATE_MODEL,
    revision: 'rev-live-new',
    height: 28965600
  });
  assert.equal(calls.liveState.length, 1);

  // When reserve-payments returns a new authoritative revision, spot preview clears atomically!
  coordinator.commitAuthoritative(APP_LAYER_RESERVE_PAYMENTS_MODEL, {
    model_revision: 'rev-res-2',
    meta: { latestHeight: 28965605, updatedAt: '2026-12-05T17:22:00.000Z' }
  });
  assert.equal(coordinator.getState().spotPreviews.length, 0);

  // onReset triggers silent forceRefresh reconcile across all lanes.
  capturedSubOptions.onReset({ reason: 'pg_reconnect', resync_jitter_ms: 0 });
  assert.equal(calls.liveState.length, 2);
  assert.equal(calls.earnings.length, 2);
  assert.equal(calls.reservePayments.length, 2);
  assert.equal(calls.baseFees.length, 1);

  coordinator.stop();
  assert.equal(streamClosed, true);
});
