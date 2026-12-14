import {
  buildAssetUsdIndex,
  buildRapidSwapSyntheticAction,
  midgardTimestampToMillis,
  normalizeRapidSwapAction,
  normalizeRapidSwapHintAction
} from './model.js';
import {
  isPlausibleRapidSwapRowMatch,
  normalizeRapidSwapHint,
  pickBestRapidSwapRowMatch
} from './reconciliation.js';
import { ProviderRequestError, requestFromProviders } from '../provider-client.js';
import { isMidgardPayloadInvalid as validateMidgardPayload, MIDGARD_ACTION_PAGE_LIMIT, RAPID_MIDGARD_VALIDATION_OPTIONS } from '../midgard-policy.js';
import { ProviderCooldownError, isProviderRateLimitError } from '../provider-policy.js';
import { MIDGARD_PUBLIC_URLS, THORNODE_PUBLIC_URLS } from '../thorchain-providers.js';

let providerLifecycle = {};
let providerSettings = { midgardBases: MIDGARD_PUBLIC_URLS, thornodeBases: THORNODE_PUBLIC_URLS, clientId: 'BooneTools' };

export function configureRapidSwapProviderLifecycle(hooks = {}, settings = {}) {
  providerLifecycle = hooks && typeof hooks === 'object' ? hooks : {};
  providerSettings = { midgardBases: MIDGARD_PUBLIC_URLS, thornodeBases: THORNODE_PUBLIC_URLS,
    clientId: 'BooneTools', ...settings };
}

function uniqueBases(values) {
  return [...new Set(values.map((value) => String(value || '').replace(/\/$/, '')).filter(Boolean))];
}

// Public compatibility exports never inspect server environment variables.
export const MIDGARD_BASES = MIDGARD_PUBLIC_URLS;
export const THORNODE_BASES = THORNODE_PUBLIC_URLS;

export const ACTION_PAGE_LIMIT = MIDGARD_ACTION_PAGE_LIMIT;
export const DIRECT_RESOLUTION_HEIGHT_BUFFER = 40;
export const RECENT_SCAN_HEIGHT_BUFFER = 80;

export class RapidSwapProviderError extends ProviderRequestError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'RapidSwapProviderError';
  }
}

function safeNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function safeString(value) {
  return String(value || '').trim();
}

function safeBoolean(value) {
  if (typeof value === 'boolean') {
    return value;
  }

  return ['1', 'true', 'yes'].includes(String(value || '').toLowerCase());
}

function coreSnapshotStale(snapshot, requiredFields = []) {
  const payload = snapshot?.payload || snapshot;
  if (!payload || snapshot?.stale || payload.stale) return true;
  if (!payload.field_meta) return false;
  return requiredFields.some((key) => {
    const status = payload.field_meta[key]?.status;
    return !Object.prototype.hasOwnProperty.call(payload, key)
      || status === 'reused'
      || status === 'error';
  });
}

function isMidgardPayloadInvalid(path, payload) {
  return validateMidgardPayload(path, payload, RAPID_MIDGARD_VALIDATION_OPTIONS);
}

export const isRapidSwapRateLimitError = isProviderRateLimitError;

export function isRapidSwapTxBackoffError(error) {
  return Boolean(
    error
    && (
      error instanceof ProviderCooldownError
      || error?.name === 'ProviderCooldownError'
      || isProviderRateLimitError(error)
    )
  );
}

export function getRapidSwapRateLimitCooldownMs(error, fallbackMs = 60 * 60 * 1000) {
  if (!isRapidSwapRateLimitError(error)) {
    return 0;
  }

  const retryAfterMs = Math.max(0, Math.trunc(safeNumber(error?.retryAfterSeconds, 0))) * 1000;
  const baseCooldownMs = Math.max(60 * 1000, Math.trunc(safeNumber(fallbackMs, 60 * 60 * 1000)));

  return Math.max(baseCooldownMs, retryAfterMs);
}

async function fetchWithFallback(bases, path, options = {}) {
  const { startIndex = 0, headers = {}, validatePayload = null, stopOnRateLimit = true } = options;
  const orderedBases = bases.map((_, offset) => bases[(startIndex + offset) % bases.length]);
  // Backend injects its durable budgeted transport. The browser retains the
  // isomorphic transport and never imports backend/database modules.
  const { requestFromProviders: requestProvider = requestFromProviders, ...hooks } = providerLifecycle;
  const payload = await requestProvider({
    bases: orderedBases,
    path,
    timeoutMs: 10_000,
    headers: {
      Accept: 'application/json',
      'x-client-id': providerSettings.clientId,
      ...headers
    },
    validateResponse: typeof validatePayload === 'function'
      ? (value) => validatePayload(path, value)
        ? `Invalid payload for ${path}`
        : null
      : null,
    ...hooks,
    shouldStop: (error) => stopOnRateLimit && !error?.skipProvider && isRapidSwapRateLimitError(error)
  });
  return { payload, index: startIndex };
}

export async function fetchThorchain(endpoint) {
  return (await fetchWithFallback(providerSettings.thornodeBases, endpoint, { stopOnRateLimit: false })).payload;
}

export async function fetchThorchainTx(txId) {
  if (!txId) {
    return null;
  }

  return fetchThorchain(`/thorchain/tx/${encodeURIComponent(String(txId))}`);
}

export async function fetchRapidSwapPriceIndex(options = {}) {
  const core = options.coreSnapshot?.payload || options.coreSnapshot || null;
  if (core && !options.allowStaleCore && coreSnapshotStale(options.coreSnapshot, ['network', 'pools'])) {
    throw new Error('Durable THORNode core snapshot is stale');
  }
  const hasCorePrices = Boolean(core?.network && Array.isArray(core?.pools));
  const [network, pools] = hasCorePrices
    ? [core.network, core.pools]
    : await Promise.all([
        fetchThorchain('/thorchain/network'),
        fetchThorchain('/thorchain/pools')
      ]);

  return buildAssetUsdIndex(network, Array.isArray(pools) ? pools : []);
}

export async function fetchMidgardActions(options = {}) {
  const params = new URLSearchParams({
    type: 'swap',
    limit: String(Math.max(1, Math.trunc(options.limit || ACTION_PAGE_LIMIT)))
  });

  if (options.nextPageToken) {
    params.set('nextPageToken', String(options.nextPageToken));
  } else if (!options.txId && !options.address && !options.fromHeight && !options.timestamp && !options.fromTimestamp) {
    const offset = Math.max(0, Math.trunc(safeNumber(options.offset, 0)));
    if (offset > 0) {
      params.set('offset', String(offset));
    } else {
      // Midgard answers the newest page far faster anchored at the current
      // time than at offset=0 (about 1 s against 13 s); both page identically.
      params.set('timestamp', String(Math.floor(Date.now() / 1000)));
    }
  }

  if (options.txId) {
    params.set('txid', String(options.txId));
  }

  if (options.address) {
    params.set('address', String(options.address));
  }

  if (options.fromHeight) {
    params.set('fromHeight', String(Math.max(0, Math.trunc(options.fromHeight))));
  }

  if (options.timestamp) {
    params.set('timestamp', String(Math.max(0, Math.trunc(options.timestamp))));
  }

  if (options.fromTimestamp) {
    params.set('fromTimestamp', String(Math.max(0, Math.trunc(options.fromTimestamp))));
  }

  const bases = Array.isArray(options.bases) && options.bases.length
    ? uniqueBases(options.bases)
    : providerSettings.midgardBases;
  const result = await fetchWithFallback(bases, `/actions?${params.toString()}`, {
    startIndex: 0,
    validatePayload: isMidgardPayloadInvalid
  });

  return {
    actions: Array.isArray(result.payload?.actions) ? result.payload.actions : [],
    nextPageToken: String(result.payload?.meta?.nextPageToken || '')
  };
}

function normalizeLatestSwapAction(action) {
  if (!action || typeof action !== 'object') {
    return null;
  }

  const dateMs = midgardTimestampToMillis(action.date);
  const txId = safeString(action?.in?.[0]?.txID || action?.txID || action?.tx_id);

  return {
    height: Math.max(0, Math.trunc(safeNumber(action.height, 0))),
    date: dateMs > 0 ? new Date(dateMs).toISOString() : '',
    status: safeString(action.status),
    source_asset: safeString(action?.in?.[0]?.coins?.[0]?.asset || action?.source_asset),
    target_asset: safeString(action?.out?.[0]?.coins?.[0]?.asset || action?.target_asset),
    tx_id: txId
  };
}

function pickHaltFlags(mimir = {}) {
  const entries = Object.entries(mimir && typeof mimir === 'object' ? mimir : {});
  const haltFlags = {};
  for (const [key, value] of entries) {
    if (/^HALT|TRADING|SIGNING/.test(key)) {
      haltFlags[key] = safeNumber(value, 0);
    }
  }

  return haltFlags;
}

function summarizeLastblock(lastblock = []) {
  const rows = Array.isArray(lastblock) ? lastblock : [];
  const thorchainHeights = rows.map((row) => safeNumber(row?.thorchain, 0)).filter((value) => value > 0);
  const signedHeights = rows.map((row) => safeNumber(row?.last_signed_out, 0)).filter((value) => value > 0);

  return {
    chain_count: rows.length,
    thorchain_height: thorchainHeights.length ? Math.max(...thorchainHeights) : 0,
    min_last_signed_out: signedHeights.length ? Math.min(...signedHeights) : 0,
    max_last_signed_out: signedHeights.length ? Math.max(...signedHeights) : 0
  };
}

function summarizeInbound(inboundAddresses = []) {
  const rows = Array.isArray(inboundAddresses) ? inboundAddresses : [];
  const tradableRows = rows.filter((row) => safeString(row?.chain));
  const pausedRows = tradableRows.filter((row) => (
    safeBoolean(row?.halted) ||
    safeBoolean(row?.global_trading_paused) ||
    safeBoolean(row?.chain_trading_paused)
  ));

  return {
    chain_count: tradableRows.length,
    paused_chain_count: pausedRows.length,
    all_trading_paused: tradableRows.length > 0 && pausedRows.length === tradableRows.length,
    sample: tradableRows.slice(0, 12).map((row) => ({
      chain: safeString(row.chain),
      halted: safeBoolean(row.halted),
      global_trading_paused: safeBoolean(row.global_trading_paused),
      chain_trading_paused: safeBoolean(row.chain_trading_paused),
      chain_lp_actions_paused: safeBoolean(row.chain_lp_actions_paused)
    }))
  };
}

function settledValue(result, fallback) {
  return result?.status === 'fulfilled' ? result.value : fallback;
}

function settledError(result) {
  return result?.status === 'rejected'
    ? safeString(result.reason?.message || result.reason)
    : '';
}

export function classifyRapidSwapSourceStatus(parts = {}) {
  const mimir = parts.mimir && typeof parts.mimir === 'object' ? parts.mimir : {};
  const haltFlags = pickHaltFlags(mimir);
  const inbound = summarizeInbound(parts.inboundAddresses);
  const lastblock = summarizeLastblock(parts.lastblock);
  const latestSwapAction = normalizeLatestSwapAction(parts.latestSwapAction);
  const fetchErrors = Object.fromEntries(
    Object.entries(parts.errors || {}).filter(([, value]) => safeString(value))
  );

  const globalTradingHalted = safeNumber(mimir.HALTTRADING, 0) > 0;
  const globalSigningHalted = safeNumber(mimir.HALTSIGNING, 0) > 0;
  const chainTradingFlags = Object.entries(haltFlags)
    .filter(([key]) => /^HALT.+TRADING$/.test(key) && key !== 'HALTTRADING')
    .map(([, value]) => safeNumber(value, 0));
  const chainSigningFlags = Object.entries(haltFlags)
    .filter(([key]) => /^HALTSIGNING.+/.test(key))
    .map(([, value]) => safeNumber(value, 0));
  const allChainTradingHalted = chainTradingFlags.length > 0 && chainTradingFlags.every((value) => value > 0);
  const allChainSigningHalted = chainSigningFlags.length > 0 && chainSigningFlags.every((value) => value > 0);
  const halted = globalTradingHalted ||
    globalSigningHalted ||
    allChainTradingHalted ||
    allChainSigningHalted ||
    inbound.all_trading_paused;

  const midgardStatus = parts.midgardRateLimited
    ? 'rate_limited'
    : fetchErrors.midgard
      ? 'error'
      : parts.midgardSkippedWsActive
        ? 'ws_active'
        : latestSwapAction
          ? 'ok'
          : 'empty';

  return {
    status: halted ? 'halted_idle' : fetchErrors.thornode || fetchErrors.midgard ? 'degraded' : 'active',
    observed_at: parts.observedAt || new Date().toISOString(),
    halted,
    trading_halted: globalTradingHalted || allChainTradingHalted || inbound.all_trading_paused,
    signing_halted: globalSigningHalted || allChainSigningHalted,
    halt_flags: haltFlags,
    inbound,
    lastblock,
    midgard: {
      status: midgardStatus,
      latest_swap_action: latestSwapAction,
      error: fetchErrors.midgard || ''
    },
    thornode: {
      status: fetchErrors.thornode ? 'error' : 'ok',
      error: fetchErrors.thornode || ''
    }
  };
}

function normalizeWsLatestSwapAction(action) {
  if (!action || typeof action !== 'object') return null;
  const height = Math.max(0, Math.trunc(safeNumber(action.height, 0)));
  const dateMs = midgardTimestampToMillis(action.date);
  if (height <= 0 && dateMs <= 0) return null;
  return {
    height,
    date: dateMs > 0 ? new Date(dateMs).toISOString() : '',
    status: safeString(action.status) || 'success',
    source_asset: safeString(action.source_asset),
    target_asset: safeString(action.target_asset),
    tx_id: safeString(action.tx_id)
  };
}

export async function fetchRapidSwapSourceStatus(options = {}) {
  const observedAt = new Date().toISOString();
  const core = options.coreSnapshot?.payload || options.coreSnapshot || null;
  const coreStale = core
    ? coreSnapshotStale(options.coreSnapshot, ['mimir', 'inbound_addresses', 'lastblock'])
    : false;
  const skipMidgardProbe = Boolean(options.skipMidgardProbe);
  const midgardResult = skipMidgardProbe
    ? { status: 'fulfilled', value: { actions: [] } }
    : (await Promise.allSettled([fetchMidgardActions({ limit: 1 })]))[0];
  const [mimirResult, inboundResult, lastblockResult] = core
    ? [
        { status: 'fulfilled', value: core.mimir || {} },
        { status: 'fulfilled', value: core.inbound_addresses || [] },
        { status: 'fulfilled', value: core.lastblock || [] }
      ]
    : await Promise.allSettled([
        fetchThorchain('/thorchain/mimir'),
        fetchThorchain('/thorchain/inbound_addresses'),
        fetchThorchain('/thorchain/lastblock')
      ]);

  const midgardError = settledError(midgardResult);
  const thornodeErrors = [
    settledError(mimirResult),
    settledError(inboundResult),
    settledError(lastblockResult)
  ].filter(Boolean);
  const latestSwapAction = skipMidgardProbe
    ? normalizeWsLatestSwapAction(options.wsLatestSwapAction)
    : (settledValue(midgardResult, { actions: [] })?.actions?.[0] || null);

  return classifyRapidSwapSourceStatus({
    observedAt,
    mimir: settledValue(mimirResult, {}),
    inboundAddresses: settledValue(inboundResult, []),
    lastblock: settledValue(lastblockResult, []),
    latestSwapAction,
    midgardSkippedWsActive: skipMidgardProbe,
    midgardRateLimited: !skipMidgardProbe && midgardResult.status === 'rejected' && isRapidSwapRateLimitError(midgardResult.reason),
    errors: {
      thornode: coreStale
        ? 'Durable THORNode core snapshot is stale'
        : thornodeErrors.join('; '),
      midgard: midgardError
    }
  });
}

function hasCachedObservedTx(hint) {
  const observed = hint?.raw_hint?.observed_tx;
  if (!observed || typeof observed !== 'object') return false;
  return Number(observed.consensus_height || 0) > 0 || Boolean(observed?.observed_tx?.tx?.id);
}

export async function enrichRapidSwapHint(hintInput = {}, options = {}) {
  const hint = normalizeRapidSwapHint(hintInput);
  if (!hint.tx_id) {
    return hint;
  }

  const fetchTx = typeof options.fetchTx === 'function' ? options.fetchTx : fetchThorchainTx;
  const observedTx = hasCachedObservedTx(hint)
    ? hint.raw_hint.observed_tx
    : await fetchTx(hint.tx_id).catch((error) => {
        options.onFetchError?.(error);
        return null;
      });
  if (!observedTx) {
    return hint;
  }

  const tx = observedTx?.observed_tx?.tx || {};

  return normalizeRapidSwapHint({
    ...hint,
    memo: hint.memo || String(tx.memo || ''),
    source_address: hint.source_address || String(tx.from_address || ''),
    observed_height: hint.observed_height || Math.max(0, Math.trunc(safeNumber(observedTx?.consensus_height, 0))),
    raw_hint: {
      ...hint.raw_hint,
      observed_tx: observedTx
    }
  });
}

function normalizeActionsToRows(actions, { observedAt, priceIndex }) {
  return (Array.isArray(actions) ? actions : [])
    .map((action) => normalizeRapidSwapAction(action, { observedAt, priceIndex }))
    .filter(Boolean);
}

export async function resolveRapidSwapHint(hintInput = {}, options = {}) {
  const observedAt = options.observedAt || new Date().toISOString();
  const priceIndex = options.priceIndex || await fetchRapidSwapPriceIndex();
  const allowMidgardLookup = Boolean(options.allowMidgardLookup);
  const addressSearchWindowBlocks = Math.max(
    1,
    Math.trunc(options.addressSearchWindowBlocks || DIRECT_RESOLUTION_HEIGHT_BUFFER)
  );
  const recentScanHeightBuffer = Math.max(
    1,
    Math.trunc(options.recentScanHeightBuffer || RECENT_SCAN_HEIGHT_BUFFER)
  );
  const recentScanMaxPages = Math.max(1, Math.trunc(options.recentScanMaxPages || 6));

  let txFetchError = null;
  const hint = options.skipTxFetch
    ? normalizeRapidSwapHint(hintInput)
    : await enrichRapidSwapHint(hintInput, {
        fetchTx: options.fetchTx,
        onFetchError: (error) => {
          txFetchError = error;
        }
      });
  const observedTx = hint?.raw_hint?.observed_tx || null;
  const buildOptions = {
    observedAt,
    ...(options.actionDate ? { actionDate: options.actionDate } : {}),
    ...(options.source ? { source: options.source } : {})
  };
  const syntheticAction = buildRapidSwapSyntheticAction(hint, observedTx || {}, buildOptions);
  const directRow = normalizeRapidSwapHintAction(hint, observedTx || {}, {
    ...buildOptions,
    priceIndex
  });
  if (directRow) {
    return {
      row: directRow,
      hint,
      resolvedBy: options.skipTxFetch && !observedTx ? 'ws_block_events' : 'thornode_tx'
    };
  }
  if (syntheticAction) {
    return {
      row: null,
      hint,
      resolvedBy: 'not_rapid',
      terminal: true,
      error: new Error('Direct THORNode reconciliation shows this swap is not rapid')
    };
  }

  if (!allowMidgardLookup) {
    return {
      row: null,
      hint,
      resolvedBy: '',
      ...(txFetchError ? { error: txFetchError, rateLimited: isRapidSwapTxBackoffError(txFetchError) } : {})
    };
  }

  if (hint.tx_id) {
    const directPayload = await fetchMidgardActions({
      txId: hint.tx_id,
      limit: 5
    }).catch(() => null);

    const directRows = normalizeActionsToRows(directPayload?.actions, { observedAt, priceIndex });
    const directMatch = pickBestRapidSwapRowMatch(directRows, hint) || directRows[0] || null;
    if (directMatch) {
      return { row: directMatch, hint, resolvedBy: 'tx_id' };
    }
  }

  if (hint.source_address) {
    const addressPayload = await fetchMidgardActions({
      address: hint.source_address,
      fromHeight: Math.max(0, hint.observed_height - addressSearchWindowBlocks),
      limit: 50
    }).catch(() => null);

    const addressRows = normalizeActionsToRows(addressPayload?.actions, { observedAt, priceIndex });
    const addressMatch = pickBestRapidSwapRowMatch(addressRows, hint);
    if (isPlausibleRapidSwapRowMatch(addressMatch, hint)) {
      return { row: addressMatch, hint, resolvedBy: 'address' };
    }
  }

  if (hint.observed_height > 0 || hint.memo || hint.source_address) {
    const recentScan = await fetchRapidSwapRows({
      maxPages: recentScanMaxPages,
      stopBelowHeight: hint.observed_height > 0
        ? Math.max(0, hint.observed_height - recentScanHeightBuffer)
        : 0,
      observedAt,
      priceIndex
    });

    const recentMatch = pickBestRapidSwapRowMatch(recentScan.rows, hint);
    if (isPlausibleRapidSwapRowMatch(recentMatch, hint)) {
      return { row: recentMatch, hint, resolvedBy: 'recent_scan' };
    }
  }

  return { row: null, hint, resolvedBy: '' };
}

export async function fetchRapidSwapRows(options = {}) {
  const maxPages = Math.max(1, Math.trunc(options.maxPages || 200));
  const knownTxIds = options.knownTxIds || null;
  const observedAt = options.observedAt || new Date().toISOString();
  const priceIndex = options.priceIndex || await fetchRapidSwapPriceIndex();
  const stopBelowHeight = Math.max(0, Math.trunc(options.stopBelowHeight || 0));

  const rowsByTxId = new Map();

  let nextPageToken = String(options.nextPageToken || '');
  let scannedPages = 0;
  let scannedActions = 0;
  let stoppedEarly = false;
  let reachedStopHeight = false;
  let consecutiveKnownPages = 0;
  let highestHeight = 0;
  let lowestHeight = Number.POSITIVE_INFINITY;
  let continuationToken = '';

  for (let page = 0; page < maxPages; page += 1) {
    const payload = await fetchMidgardActions({
      nextPageToken,
      limit: ACTION_PAGE_LIMIT
    });
    const actions = payload.actions || [];

    scannedPages += 1;
    scannedActions += actions.length;

    let foundNewOnPage = false;
    let foundAnyRapidOnPage = false;
    let pageLowestHeight = Number.POSITIVE_INFINITY;

    for (const action of actions) {
      const actionHeight = Math.max(0, Math.trunc(safeNumber(action?.height, 0)));
      if (actionHeight > 0) {
        highestHeight = Math.max(highestHeight, actionHeight);
        lowestHeight = Math.min(lowestHeight, actionHeight);
        pageLowestHeight = Math.min(pageLowestHeight, actionHeight);
      }

      const row = normalizeRapidSwapAction(action, {
        observedAt,
        priceIndex
      });

      if (row?.tx_id) {
        const txId = String(row.tx_id);
        foundAnyRapidOnPage = true;
        if (knownTxIds && !knownTxIds.has(txId)) {
          foundNewOnPage = true;
        }
        rowsByTxId.set(txId, row);
      }
    }

    if (stopBelowHeight > 0 && Number.isFinite(pageLowestHeight) && pageLowestHeight <= stopBelowHeight) {
      reachedStopHeight = true;
      continuationToken = '';
      break;
    }

    if (knownTxIds && foundAnyRapidOnPage) {
      if (!foundNewOnPage) {
        consecutiveKnownPages += 1;
      } else {
        consecutiveKnownPages = 0;
      }

      if (consecutiveKnownPages >= 3) {
        stoppedEarly = true;
        continuationToken = String(payload.nextPageToken || '');
        break;
      }
    }

    if (!payload.nextPageToken) {
      continuationToken = '';
      break;
    }

    nextPageToken = payload.nextPageToken;
    continuationToken = nextPageToken;
  }

  return {
    rows: [...rowsByTxId.values()],
    scannedPages,
    scannedActions,
    observedAt,
    stoppedEarly,
    reachedStopHeight,
    highestHeight,
    lowestHeight: Number.isFinite(lowestHeight) ? lowestHeight : 0,
    nextPageToken: continuationToken
  };
}
