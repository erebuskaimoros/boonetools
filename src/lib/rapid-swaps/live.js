import {
  getRapidSwapLegVolumeUsd,
  getRapidSwapRouteVolumeUsd
} from '../../../shared/rapid-swaps/volume.js';

export const RAPID_SWAPS_LIVE_MODEL = 'rapid-swaps-summary:v1';
export const RAPID_SWAPS_PREVIEW_LIMIT = 50;
export const RAPID_SWAPS_FLASH_MS = 2_500;

function normalizeTxId(value) {
  return String(value ?? '').trim().toUpperCase();
}

function normalizeIso(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

function safeNonNegativeInt(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.trunc(numeric) : 0;
}

function collectAuthoritativeTxIds(snapshot = {}) {
  const ids = new Set();
  for (const list of [snapshot?.all_swaps, snapshot?.latest_20, snapshot?.recent_24h]) {
    if (!Array.isArray(list)) continue;
    for (const row of list) {
      const txId = normalizeTxId(row?.tx_id);
      if (txId) ids.add(txId);
    }
  }
  return ids;
}

function comparePreviewOrder(left, right) {
  const rightTime = Date.parse(right?.action_date || right?.observed_at || '') || 0;
  const leftTime = Date.parse(left?.action_date || left?.observed_at || '') || 0;
  if (rightTime !== leftTime) return rightTime - leftTime;
  const heightDiff = (Number(right?.action_height) || 0) - (Number(left?.action_height) || 0);
  if (heightDiff !== 0) return heightDiff;
  return String(left?.tx_id || '').localeCompare(String(right?.tx_id || ''));
}

function pruneFlashMap(flashedUntilByTxId, nowMs) {
  const next = {};
  for (const [txId, until] of Object.entries(flashedUntilByTxId || {})) {
    if (Number.isFinite(until) && until > nowMs) {
      next[txId] = until;
    }
  }
  return next;
}

export function createRapidSwapsLiveState() {
  return {
    previews: [],
    knownRevision: null,
    knownTxIds: [],
    flashedUntilByTxId: {}
  };
}

export function normalizeRapidSwapPreview(input, options = {}) {
  if (!input || typeof input !== 'object') return null;
  const rawSwap = input.swap && typeof input.swap === 'object' ? input.swap : input;
  const txId = normalizeTxId(rawSwap.tx_id);
  if (!txId) return null;

  const fallbackIso = normalizeIso(options.fallbackIso) || new Date().toISOString();
  const observedAt = normalizeIso(rawSwap.observed_at) || normalizeIso(rawSwap.action_date) || fallbackIso;
  const actionDate = normalizeIso(rawSwap.action_date) || observedAt;
  const legVolumeUsd = getRapidSwapLegVolumeUsd(rawSwap);
  const routeVolumeUsd = getRapidSwapRouteVolumeUsd(rawSwap);
  const actionHeight = safeNonNegativeInt(rawSwap.action_height || input.height);

  return {
    tx_id: txId,
    action_height: actionHeight,
    action_date: actionDate,
    observed_at: observedAt,
    source_asset: String(rawSwap.source_asset || '').trim(),
    target_asset: String(rawSwap.target_asset || '').trim(),
    leg_volume_usd: legVolumeUsd,
    route_volume_usd: routeVolumeUsd,
    comparable_volume_usd: legVolumeUsd,
    streaming_quantity: safeNonNegativeInt(rawSwap.streaming_quantity),
    streaming_count: safeNonNegativeInt(rawSwap.streaming_count),
    blocks_used: safeNonNegativeInt(rawSwap.blocks_used),
    affiliate: String(rawSwap.affiliate || '').trim(),
    is_limit_order: Boolean(rawSwap.is_limit_order),
    _preview: true
  };
}

export function addRapidSwapPreview(state = createRapidSwapsLiveState(), previewInput, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const limit = Math.max(1, Math.trunc(Number(options.limit) || RAPID_SWAPS_PREVIEW_LIMIT));
  const flashMs = Math.max(0, Math.trunc(Number(options.flashMs ?? RAPID_SWAPS_FLASH_MS)));
  const swap = normalizeRapidSwapPreview(previewInput, {
    fallbackIso: new Date(nowMs).toISOString()
  });
  if (!swap) return state;

  const knownSet = new Set(Array.isArray(state.knownTxIds) ? state.knownTxIds : []);
  if (knownSet.has(swap.tx_id)) {
    return state;
  }

  const existingPreviews = Array.isArray(state.previews) ? state.previews : [];
  const alreadyBuffered = existingPreviews.some((row) => row.tx_id === swap.tx_id);
  const nextPreviews = [
    swap,
    ...existingPreviews.filter((row) => row.tx_id !== swap.tx_id)
  ]
    .sort(comparePreviewOrder)
    .slice(0, limit);

  const nextFlashMap = pruneFlashMap(state.flashedUntilByTxId, nowMs);
  if (!alreadyBuffered && flashMs > 0) {
    nextFlashMap[swap.tx_id] = nowMs + flashMs;
  }

  return {
    ...state,
    previews: nextPreviews,
    flashedUntilByTxId: nextFlashMap
  };
}

export function reconcileRapidSwapsSnapshot(state = createRapidSwapsLiveState(), snapshot = {}, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const knownSet = collectAuthoritativeTxIds(snapshot);
  const incomingRevision = String(snapshot?.model_revision || '').trim() || null;
  const previousRevision = state.knownRevision || null;
  const revisionAdvanced = Boolean(incomingRevision && previousRevision && incomingRevision !== previousRevision);
  const snapshotAsOfMs = Date.parse(String(snapshot?.as_of || ''));

  const existingPreviews = Array.isArray(state.previews) ? state.previews : [];
  const nextPreviews = existingPreviews.filter((preview) => {
    if (knownSet.has(preview.tx_id)) return false;
    if (!revisionAdvanced) return true;
    const previewObservedMs = Date.parse(String(preview.observed_at || ''));
    return Number.isFinite(previewObservedMs)
      && Number.isFinite(snapshotAsOfMs)
      && previewObservedMs > snapshotAsOfMs;
  });

  return {
    previews: nextPreviews,
    knownRevision: incomingRevision || previousRevision,
    knownTxIds: [...knownSet],
    flashedUntilByTxId: pruneFlashMap(state.flashedUntilByTxId, nowMs)
  };
}

export function pruneRapidSwapFlashes(state = createRapidSwapsLiveState(), nowMs = Date.now()) {
  const current = state.flashedUntilByTxId || {};
  const next = pruneFlashMap(current, nowMs);
  if (Object.keys(next).length === Object.keys(current).length) return state;
  return {
    ...state,
    flashedUntilByTxId: next
  };
}

export function isRapidSwapFlashing(state, txId, nowMs = Date.now()) {
  const normalized = normalizeTxId(txId);
  if (!normalized) return false;
  const until = Number(state?.flashedUntilByTxId?.[normalized]);
  return Number.isFinite(until) && until > nowMs;
}

export function isDefaultRapidSwapsTableView(view = {}) {
  const page = Number(view.currentPage ?? 1);
  const sortColumn = String(view.sortColumn || 'date');
  const sortAsc = Boolean(view.sortAsc);
  const filterPath = String(view.filterPath || '').trim();
  const filterMinUsd = Number(view.filterMinUsd) || 0;
  const filterMinSubs = Number(view.filterMinSubs) || 0;
  return (
    page === 1
    && sortColumn === 'date'
    && !sortAsc
    && !filterPath
    && filterMinUsd <= 0
    && filterMinSubs <= 0
  );
}

export function selectRapidSwapsTableRows(serverRows = [], liveState = createRapidSwapsLiveState(), options = {}) {
  const authoritative = Array.isArray(serverRows) ? serverRows : [];
  const pageSize = Math.max(1, Math.trunc(Number(options.pageSize) || 20));
  const serverTxIds = new Set(authoritative.map((row) => normalizeTxId(row?.tx_id)).filter(Boolean));
  const unseenPreviews = (Array.isArray(liveState?.previews) ? liveState.previews : [])
    .filter((row) => row?.tx_id && !serverTxIds.has(normalizeTxId(row.tx_id)));

  if (!isDefaultRapidSwapsTableView(options)) {
    return {
      rows: authoritative,
      pendingPreviewCount: unseenPreviews.length,
      prependedCount: 0,
      mode: 'anchored'
    };
  }

  if (unseenPreviews.length === 0) {
    return {
      rows: authoritative,
      pendingPreviewCount: 0,
      prependedCount: 0,
      mode: 'live-prepend'
    };
  }

  return {
    rows: [...unseenPreviews, ...authoritative].slice(0, pageSize),
    pendingPreviewCount: 0,
    prependedCount: unseenPreviews.length,
    mode: 'live-prepend'
  };
}
