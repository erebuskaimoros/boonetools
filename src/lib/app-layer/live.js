import { subscribeLiveStream } from '../api/chain-stream.js';
import { localTimeZone } from '../utils/datetime.js';

export const APP_LAYER_LIVE_STATE_MODEL = 'app-layer-live-state:v3';
export const APP_LAYER_EARNINGS_MODEL = 'app-layer-base-layer-earnings:v1';
export const APP_LAYER_RESERVE_PAYMENTS_MODEL = 'app-layer-reserve-payments:v1';
export const APP_LAYER_BASE_FEES_MODEL = 'app-layer-base-fees:v1';

export const APP_LAYER_LIVE_MODELS = Object.freeze([
  APP_LAYER_LIVE_STATE_MODEL,
  APP_LAYER_EARNINGS_MODEL
]);

export const MAX_APP_LAYER_SPOT_PREVIEWS = 12;

const MODEL_TO_LANE = Object.freeze({
  [APP_LAYER_LIVE_STATE_MODEL]: 'liveState',
  [APP_LAYER_EARNINGS_MODEL]: 'earnings',
  [APP_LAYER_RESERVE_PAYMENTS_MODEL]: 'reservePayments',
  [APP_LAYER_BASE_FEES_MODEL]: 'baseFees'
});

function nonEmptyString(value) {
  const normalized = String(value ?? '').trim();
  return normalized || null;
}

function positiveInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && Math.trunc(num) > 0 ? Math.trunc(num) : null;
}

function positiveNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function nonNegativeNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function validIso(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function extractAuthoritativeSignature(modelKey, payload) {
  if (!payload || typeof payload !== 'object') {
    return { revision: null, latestHeight: 0, asOf: null };
  }

  const explicitRevision = nonEmptyString(
    payload.model_revision ?? payload.meta?.modelRevision ?? payload.meta?.model_revision
  );

  if (modelKey === APP_LAYER_LIVE_STATE_MODEL) {
    const asOf = validIso(payload.as_of || payload.fetched_at);
    const latestHeight = positiveInt(payload.collector_invalidation?.last_height) || 0;
    const revision = explicitRevision || (asOf ? `${asOf}#${latestHeight}` : null);
    return { revision, latestHeight, asOf };
  }

  if (modelKey === APP_LAYER_EARNINGS_MODEL) {
    const asOf = validIso(payload.meta?.generatedAt);
    const latestDaily = Array.isArray(payload.daily) ? payload.daily.at(-1) : null;
    const latestHeight = positiveInt(latestDaily?.baseline_height) || 0;
    const fallbackSig = asOf
      ? `${asOf}#${Math.round((Number(payload.meta?.totalInflowUsd) || 0) * 100)}`
      : null;
    return {
      revision: explicitRevision || fallbackSig,
      latestHeight,
      asOf
    };
  }

  if (modelKey === APP_LAYER_RESERVE_PAYMENTS_MODEL) {
    const latestHeight = positiveInt(payload.meta?.latestHeight) || 0;
    const asOf = validIso(payload.meta?.updatedAt || payload.meta?.generatedAt);
    const fallbackSig = [
      asOf || '',
      latestHeight,
      Number(payload.meta?.settlementEventCount ?? payload.meta?.eventCount) || 0,
      Math.round((Number(payload.meta?.totalPaymentUsd) || 0) * 100),
      Math.round((Number(payload.meta?.totalPolUsd) || 0) * 100),
      Math.round((Number(payload.meta?.totalPaymentRune) || 0) * 1e6),
      Math.round((Number(payload.meta?.totalPolRune) || 0) * 1e6)
    ].join('|');
    return {
      revision: explicitRevision || fallbackSig,
      latestHeight,
      asOf
    };
  }

  if (modelKey === APP_LAYER_BASE_FEES_MODEL) {
    const latestHeight = positiveInt(payload.meta?.latestHeight)
      || positiveInt(payload.recent_events?.[0]?.height)
      || 0;
    const asOf = validIso(payload.meta?.updatedAt || payload.meta?.generatedAt);
    const totalUsd = payload.meta?.totalLiquidityFeeUsd;
    const fallbackSig = [
      asOf || '',
      latestHeight,
      Number(payload.meta?.matchedSwapFeeEventCount) || 0,
      totalUsd === null || totalUsd === undefined ? 'null' : Math.round(Number(totalUsd) * 100),
      Math.round((Number(payload.meta?.pricedLiquidityFeeUsd) || 0) * 100),
      Number(payload.meta?.unpricedEventCount) || 0,
      Math.round((Number(payload.meta?.totalLiquidityFeeRune) || 0) * 1e6)
    ].join('|');
    return {
      revision: explicitRevision || fallbackSig,
      latestHeight,
      asOf
    };
  }

  return {
    revision: explicitRevision,
    latestHeight: positiveInt(payload.meta?.latestHeight) || 0,
    asOf: validIso(payload.as_of || payload.meta?.updatedAt || payload.meta?.generatedAt)
  };
}

function resolvePreviewAmountRune(kind, summary) {
  if (kind === 'base_fee') {
    const direct = nonNegativeNumber(summary.liquidity_fee_rune ?? summary.amount_rune);
    if (direct !== null) return direct;
    if (Array.isArray(summary.events) && summary.events.length) {
      return summary.events.reduce(
        (sum, item) => sum + (nonNegativeNumber(item?.liquidity_fee_rune ?? item?.amount_rune) || 0),
        0
      );
    }
    return 0;
  }

  const direct = nonNegativeNumber(summary.amount_rune ?? summary.liquidity_fee_rune);
  if (direct !== null) return direct;
  if (Array.isArray(summary.events) && summary.events.length) {
    return summary.events.reduce(
      (sum, item) => sum + (nonNegativeNumber(item?.amount_rune) || 0),
      0
    );
  }
  return 0;
}

export function normalizeAppLayerPreview(event, context = {}) {
  if (!event || typeof event !== 'object') return null;
  const kind = nonEmptyString(event.kind);
  if (!kind) return null;

  const height = positiveInt(event.height);
  const blockTime = validIso(event.block_time ?? event.blockTime);
  const summary = event.summary && typeof event.summary === 'object' && !Array.isArray(event.summary)
    ? event.summary
    : {};

  // Strictly validate spot price: 0, negative, NaN, or missing stays null so
  // the UI renders USD PENDING instead of fabricating $0 or blending into totals.
  const spotRunePriceUsd = positiveNumber(event.spot_rune_price_usd ?? event.spotRunePriceUsd);
  const spotPriceAsOf = spotRunePriceUsd !== null
    ? validIso(event.spot_price_as_of ?? event.spotPriceAsOf)
    : null;

  const amountRune = resolvePreviewAmountRune(kind, summary);
  const spotUsdEstimate = spotRunePriceUsd !== null && Number.isFinite(amountRune)
    ? amountRune * spotRunePriceUsd
    : null;
  const eventCount = positiveInt(summary.event_count)
    || (Array.isArray(summary.events) && summary.events.length ? summary.events.length : 1);
  const firstEvent = Array.isArray(summary.events) ? summary.events[0] : null;
  const identityToken = nonEmptyString(
    firstEvent?.event_key || firstEvent?.tx_id || firstEvent?.swap_id || blockTime
  ) || String(context.seq || 0);
  const id = `${kind}:${height || 0}:${identityToken}`;

  const baselineRevisions = {
    liveState: nonEmptyString(context.revisions?.liveState),
    earnings: nonEmptyString(context.revisions?.earnings),
    reservePayments: nonEmptyString(context.revisions?.reservePayments),
    baseFees: nonEmptyString(context.revisions?.baseFees)
  };

  return {
    id,
    kind,
    height,
    blockTime,
    spotRunePriceUsd,
    spotPriceAsOf,
    amountRune,
    spotUsdEstimate,
    usdPending: spotUsdEstimate === null,
    eventCount,
    reserveEventCount: nonNegativeNumber(summary.reserve_event_count) ?? 0,
    polEventCount: nonNegativeNumber(summary.pol_event_count) ?? 0,
    reserveRune: nonNegativeNumber(summary.reserve_rune) ?? 0,
    polRune: nonNegativeNumber(summary.pol_rune) ?? 0,
    pools: Array.isArray(summary.pools)
      ? summary.pools.map((pool) => nonEmptyString(pool)).filter(Boolean).slice(0, 6)
      : [],
    routes: Array.isArray(summary.routes)
      ? summary.routes.map((route) => nonEmptyString(route)).filter(Boolean).slice(0, 6)
      : [],
    receivedAt: Number(context.receivedAt) || Date.now(),
    baselineRevisions
  };
}

export function mergeAppLayerPreview(previews, event, options = {}) {
  const list = Array.isArray(previews) ? previews : [];
  const normalized = normalizeAppLayerPreview(event, options);
  if (!normalized) return list;

  // Ignore previews strictly older than the already-committed authoritative height
  // for their own lane, while still accepting same-height or newer previews so
  // unpriced/second-in-block events remain visible until the next revision commits.
  const laneLatestHeight = normalized.kind === 'reserve_payment'
    ? (positiveInt(options.latestHeights?.reservePayments) || 0)
    : normalized.kind === 'base_fee'
      ? (positiveInt(options.latestHeights?.baseFees) || 0)
      : 0;
  if (normalized.height !== null && laneLatestHeight > 0 && normalized.height < laneLatestHeight) {
    return list;
  }

  const maxItems = positiveInt(options.maxItems) || MAX_APP_LAYER_SPOT_PREVIEWS;
  const next = list.filter((item) => item.id !== normalized.id);
  next.unshift(normalized);
  next.sort((left, right) => {
    const heightDiff = (right.height || 0) - (left.height || 0);
    if (heightDiff !== 0) return heightDiff;
    return (right.receivedAt || 0) - (left.receivedAt || 0);
  });
  return next.slice(0, maxItems);
}

export function pruneSupersededAppLayerPreviews(previews, update = {}) {
  const list = Array.isArray(previews) ? previews : [];
  if (!list.length) return list;

  const modelKey = nonEmptyString(update.modelKey);
  const revision = nonEmptyString(update.revision);
  const latestHeight = positiveInt(update.latestHeight) || 0;

  return list.filter((preview) => {
    if (modelKey === APP_LAYER_RESERVE_PAYMENTS_MODEL && preview.kind === 'reserve_payment') {
      if (revision && preview.baselineRevisions?.reservePayments !== revision) {
        return false;
      }
      if (
        preview.height !== null
        && latestHeight > 0
        && preview.height <= latestHeight
        && !preview.baselineRevisions?.reservePayments
      ) {
        return false;
      }
      return true;
    }

    if (modelKey === APP_LAYER_BASE_FEES_MODEL && preview.kind === 'base_fee') {
      if (revision && preview.baselineRevisions?.baseFees !== revision) {
        return false;
      }
      if (
        preview.height !== null
        && latestHeight > 0
        && preview.height <= latestHeight
        && !preview.baselineRevisions?.baseFees
      ) {
        return false;
      }
      return true;
    }

    if (
      (modelKey === APP_LAYER_LIVE_STATE_MODEL || modelKey === APP_LAYER_EARNINGS_MODEL)
      && preview.kind === 'collector_balance'
    ) {
      const lane = MODEL_TO_LANE[modelKey];
      if (revision && preview.baselineRevisions?.[lane] !== revision) {
        return false;
      }
    }

    return true;
  });
}

export function formatSpotClockHHMM(isoTimestamp, options = {}) {
  const valid = validIso(isoTimestamp);
  if (!valid) return null;
  const timeZone = options.timeZone || localTimeZone();
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone
    }).format(new Date(valid));
    return formatted || null;
  } catch {
    return null;
  }
}

export function formatSpotPreviewBannerLabel(previews, options = {}) {
  const list = Array.isArray(previews) ? previews : [];
  const pricedItem = list.find((item) => item.spotRunePriceUsd !== null && item.spotPriceAsOf);
  const clockSource = pricedItem?.spotPriceAsOf || list[0]?.blockTime || null;
  const hhmm = formatSpotClockHHMM(clockSource, options);
  if (hhmm) {
    return `RECENT · SPOT EST. @ ${hhmm}`;
  }
  return 'RECENT · SPOT EST.';
}

export function formatStreamStatusBadge(streamState) {
  const status = String(streamState?.status || 'closed');
  if (status === 'live') return { tone: 'ok', label: 'SSE LIVE' };
  if (status === 'reconnecting') return { tone: 'warn', label: 'SSE RECONNECTING' };
  if (status === 'connecting') return { tone: 'idle', label: 'SSE CONNECTING' };
  if (status === 'paused') return { tone: 'idle', label: 'SSE PAUSED' };
  return { tone: 'idle', label: 'POLLING' };
}

function createInitialStreamState() {
  return {
    status: 'closed',
    generationId: null,
    headHeight: null,
    enabledModels: [],
    liveHintsEnabled: false,
    lastEventAt: null
  };
}

export function createAppLayerLiveCoordinator(options = {}) {
  const subscribeStream = options.subscribeLiveStream || subscribeLiveStream;
  const models = Array.isArray(options.models) && options.models.length
    ? [...options.models]
    : [...APP_LAYER_LIVE_MODELS];
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const random = typeof options.random === 'function' ? options.random : () => Math.random();
  const setTimeoutFn = options.setTimeoutFn || ((fn, delay) => globalThis.setTimeout(fn, delay));
  const clearTimeoutFn = options.clearTimeoutFn || ((handle) => globalThis.clearTimeout(handle));
  const emitState = typeof options.onStateChange === 'function' ? options.onStateChange : () => {};

  const laneRefreshers = {
    liveState: options.refreshLiveState || null,
    earnings: options.refreshEarnings || null,
    reservePayments: options.refreshReservePayments || null,
    baseFees: options.refreshBaseFees || null
  };

  const laneGenerations = {
    liveState: 0,
    earnings: 0,
    reservePayments: 0,
    baseFees: 0
  };

  const revisions = {
    liveState: null,
    earnings: null,
    reservePayments: null,
    baseFees: null
  };

  const latestHeights = {
    liveState: 0,
    earnings: 0,
    reservePayments: 0,
    baseFees: 0
  };

  const authoritativeAsOf = {
    liveState: null,
    earnings: null,
    reservePayments: null,
    baseFees: null
  };

  let streamState = createInitialStreamState();
  let spotPreviews = [];
  let previewSeq = 0;
  let subscription = null;
  let resetTimer = null;
  let stopped = false;

  function getState() {
    return {
      streamState: { ...streamState, enabledModels: [...(streamState.enabledModels || [])] },
      spotPreviews: [...spotPreviews],
      revisions: { ...revisions },
      latestHeights: { ...latestHeights },
      authoritativeAsOf: { ...authoritativeAsOf }
    };
  }

  function notifyChange() {
    if (stopped) return;
    emitState(getState());
  }

  function beginLaneRequest(lane) {
    if (!Object.prototype.hasOwnProperty.call(laneGenerations, lane)) return 0;
    laneGenerations[lane] += 1;
    return laneGenerations[lane];
  }

  function isCurrentLaneRequest(lane, generation) {
    if (!Object.prototype.hasOwnProperty.call(laneGenerations, lane)) return true;
    return generation === laneGenerations[lane];
  }

  function commitAuthoritative(modelKey, payload, opts = {}) {
    const lane = MODEL_TO_LANE[modelKey];
    if (!lane) return false;
    if (opts.generation != null && !isCurrentLaneRequest(lane, opts.generation)) {
      return false;
    }

    const signature = extractAuthoritativeSignature(modelKey, payload);
    if (signature.revision) revisions[lane] = signature.revision;
    if (signature.latestHeight > 0) latestHeights[lane] = signature.latestHeight;
    if (signature.asOf) authoritativeAsOf[lane] = signature.asOf;

    const nextPreviews = pruneSupersededAppLayerPreviews(spotPreviews, {
      modelKey,
      revision: signature.revision,
      latestHeight: signature.latestHeight
    });
    const previewsChanged = nextPreviews.length !== spotPreviews.length;
    spotPreviews = nextPreviews;
    if (previewsChanged || opts.notify !== false) {
      notifyChange();
    }
    return true;
  }

  function triggerLaneRefetch(lane, opts = { silent: true, forceRefresh: true }) {
    const fn = laneRefreshers[lane];
    if (typeof fn !== 'function' || stopped) return;
    Promise.resolve(fn(opts)).catch(() => {});
  }

  function handleModelReady(event) {
    if (stopped || !event || typeof event !== 'object') return;
    const modelKey = nonEmptyString(event.model);
    const revision = nonEmptyString(event.revision);
    const lane = modelKey ? MODEL_TO_LANE[modelKey] : null;
    if (!lane) return;

    if (revision && revisions[lane] === revision) {
      return;
    }

    if (modelKey === APP_LAYER_LIVE_STATE_MODEL) {
      triggerLaneRefetch('liveState', { silent: true, forceRefresh: true });
      if (event.meta?.earningsUpdated) {
        triggerLaneRefetch('earnings', { silent: true, forceRefresh: true });
      }
      if (spotPreviews.some((item) => item.kind === 'reserve_payment')) {
        triggerLaneRefetch('reservePayments', { silent: true, forceRefresh: true });
      }
      if (spotPreviews.some((item) => item.kind === 'base_fee')) {
        triggerLaneRefetch('baseFees', { silent: true, forceRefresh: true });
      }
      return;
    }

    if (modelKey === APP_LAYER_EARNINGS_MODEL) {
      triggerLaneRefetch('earnings', { silent: true, forceRefresh: true });
      if (spotPreviews.some((item) => item.kind === 'reserve_payment')) {
        triggerLaneRefetch('reservePayments', { silent: true, forceRefresh: true });
      }
      if (spotPreviews.some((item) => item.kind === 'base_fee')) {
        triggerLaneRefetch('baseFees', { silent: true, forceRefresh: true });
      }
      return;
    }

    triggerLaneRefetch(lane, { silent: true, forceRefresh: true });
  }

  function applyPreview(event) {
    if (stopped) return false;
    previewSeq += 1;
    const next = mergeAppLayerPreview(spotPreviews, event, {
      revisions,
      latestHeights,
      receivedAt: now(),
      seq: previewSeq
    });
    if (next === spotPreviews) return false;
    spotPreviews = next;
    notifyChange();
    return true;
  }

  function handleReset(reset) {
    if (stopped) return;
    if (resetTimer != null) {
      clearTimeoutFn(resetTimer);
      resetTimer = null;
    }
    const maxJitter = Math.min(5_000, Math.max(0, Math.trunc(Number(reset?.resync_jitter_ms) || 0)));
    const delayMs = maxJitter > 0 ? Math.round(Math.max(0, Math.min(1, random())) * maxJitter) : 0;
    const runReconcile = () => {
      resetTimer = null;
      if (stopped) return;
      triggerLaneRefetch('liveState', { silent: true, forceRefresh: true });
      triggerLaneRefetch('earnings', { silent: true, forceRefresh: true });
      triggerLaneRefetch('reservePayments', { silent: true, forceRefresh: true });
      triggerLaneRefetch('baseFees', { silent: true, forceRefresh: true });
    };
    if (delayMs === 0) {
      runReconcile();
    } else {
      resetTimer = setTimeoutFn(runReconcile, delayMs);
    }
  }

  function handleStreamStateChange(nextStreamState) {
    if (stopped || !nextStreamState) return;
    streamState = {
      ...createInitialStreamState(),
      ...nextStreamState,
      enabledModels: Array.isArray(nextStreamState.enabledModels)
        ? [...nextStreamState.enabledModels]
        : []
    };
    notifyChange();
  }

  function start() {
    if (subscription || stopped) return subscription;
    subscription = subscribeStream({
      models,
      EventSourceImpl: options.EventSourceImpl,
      baseUrl: options.baseUrl,
      manager: options.manager,
      onModelReady: handleModelReady,
      onAppLayerPreview: applyPreview,
      onReset: handleReset,
      onStateChange: handleStreamStateChange
    });
    if (typeof subscription?.getState === 'function') {
      handleStreamStateChange(subscription.getState());
    }
    return subscription;
  }

  function stop() {
    stopped = true;
    if (resetTimer != null) {
      clearTimeoutFn(resetTimer);
      resetTimer = null;
    }
    if (subscription) {
      subscription.close?.();
      subscription = null;
    }
  }

  return {
    start,
    stop,
    getState,
    beginLaneRequest,
    isCurrentLaneRequest,
    commitAuthoritative,
    handleModelReady,
    applyPreview,
    handleReset
  };
}
