function safeNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function safeString(value) {
  return String(value || '');
}

function safeBoolean(value) {
  if (typeof value === 'boolean') {
    return value;
  }

  return ['1', 'true', 'yes'].includes(String(value || '').toLowerCase());
}

function safeStats(syncState) {
  return syncState?.stats_json && typeof syncState.stats_json === 'object'
    ? syncState.stats_json
    : {};
}

function safeTimestampMs(value, fallback = 0) {
  const timestamp = Date.parse(String(value || ''));
  return Number.isFinite(timestamp) ? timestamp : fallback;
}

function clampPageBudget(value, fallback, maxValue) {
  const normalized = Math.max(1, Math.trunc(safeNumber(value, fallback)));
  const ceiling = Math.max(1, Math.trunc(safeNumber(maxValue, normalized)));
  return Math.min(normalized, ceiling);
}

export function buildRapidSwapCanonicalScanPlan(options = {}) {
  const syncState = options.syncState || null;
  const nowMs = safeNumber(options.nowMs, Date.now());
  const requestedHeadMaxPages = Math.max(1, Math.trunc(safeNumber(options.headMaxPages || options.maxPages, 200)));
  const requestedCatchupMaxPages = Math.max(1, Math.trunc(safeNumber(options.catchupMaxPages || requestedHeadMaxPages, requestedHeadMaxPages)));
  const overlapBlocks = Math.max(0, Math.trunc(safeNumber(options.overlapBlocks, 0)));
  const lastScannedHeight = Math.max(0, Math.trunc(safeNumber(syncState?.last_scanned_height, 0)));
  const stopBelowHeight = lastScannedHeight > 0
    ? Math.max(0, lastScannedHeight - overlapBlocks)
    : 0;
  const stats = safeStats(syncState);
  const catchupNextPageToken = safeString(stats.catchup_next_page_token || stats.next_page_token);
  const catchupStopBelowHeight = Math.max(
    0,
    Math.trunc(safeNumber(stats.catchup_stop_below_height || stats.stop_below_height, stopBelowHeight))
  );
  const lagging = Boolean(stats.lagging);
  const catchupMaxPages = clampPageBudget(
    options.catchupPages,
    Math.min(2, requestedCatchupMaxPages),
    requestedCatchupMaxPages
  );
  const hasCatchupCursor = lagging && catchupNextPageToken && catchupStopBelowHeight > 0;
  const rateLimitedUntilMs = safeTimestampMs(stats.rate_limited_until);
  if (rateLimitedUntilMs > nowMs) {
    return {
      shouldScan: false,
      skipReason: 'rate_limited',
      nextScanAt: new Date(rateLimitedUntilMs).toISOString(),
      head: null,
      catchup: null
    };
  }

  const sourceIdleUntilMs = safeTimestampMs(stats.source_idle_until);
  if (sourceIdleUntilMs > nowMs && !safeBoolean(options.force)) {
    if (hasCatchupCursor) {
      return {
        shouldScan: true,
        skipReason: 'source_idle_catchup',
        nextScanAt: '',
        head: null,
        catchup: {
          maxPages: catchupMaxPages,
          nextPageToken: catchupNextPageToken,
          stopBelowHeight: catchupStopBelowHeight
        }
      };
    }

    return {
      shouldScan: false,
      skipReason: 'source_idle',
      nextScanAt: new Date(sourceIdleUntilMs).toISOString(),
      head: null,
      catchup: null
    };
  }

  const scanIntervalMs = Math.max(0, Math.trunc(safeNumber(options.scanIntervalMs, 0)));
  const lastScannedAtMs = safeTimestampMs(syncState?.last_scanned_at);
  if (
    scanIntervalMs > 0 &&
    lastScannedAtMs > 0 &&
    nowMs - lastScannedAtMs < scanIntervalMs &&
    !safeBoolean(options.force)
  ) {
    return {
      shouldScan: false,
      skipReason: 'scan_interval',
      nextScanAt: new Date(lastScannedAtMs + scanIntervalMs).toISOString(),
      head: null,
      catchup: null
    };
  }

  const headMaxPages = lagging
    ? clampPageBudget(options.laggingHeadPages, Math.min(2, requestedHeadMaxPages), requestedHeadMaxPages)
    : clampPageBudget(options.normalHeadPages, Math.min(4, requestedHeadMaxPages), requestedHeadMaxPages);

  return {
    shouldScan: true,
    skipReason: '',
    nextScanAt: '',
    head: {
      maxPages: headMaxPages,
      stopBelowHeight
    },
    catchup: hasCatchupCursor
      ? {
          maxPages: catchupMaxPages,
          nextPageToken: catchupNextPageToken,
          stopBelowHeight: catchupStopBelowHeight
        }
      : null
  };
}

export function shouldSkipRapidSwapCanonicalScanForHealthyListener(wsListenerState, options = {}) {
  if (!wsListenerState || String(wsListenerState.status || '') !== 'running') {
    return false;
  }

  const nowMs = safeNumber(options.nowMs, Date.now());
  const heartbeatGraceMs = Math.max(1000, Math.trunc(safeNumber(options.heartbeatGraceMs, 3 * 60 * 1000)));
  const blockProgressGraceMs = Math.max(1000, Math.trunc(safeNumber(options.blockProgressGraceMs, heartbeatGraceMs)));
  const stableUptimeMs = Math.max(0, Math.trunc(safeNumber(options.stableUptimeMs, 10 * 60 * 1000)));
  const finishedAtMs = safeTimestampMs(wsListenerState.finished_at);
  if (finishedAtMs <= 0 || nowMs - finishedAtMs > heartbeatGraceMs) {
    return false;
  }

  const lastBlockReceivedAtMs = safeTimestampMs(wsListenerState?.stats_json?.last_block_received_at);
  if (lastBlockReceivedAtMs <= 0 || nowMs - lastBlockReceivedAtMs > blockProgressGraceMs) {
    return false;
  }

  const uptimeMs = Math.max(0, Math.trunc(safeNumber(wsListenerState?.stats_json?.uptime_seconds, 0))) * 1000;
  const blocksProcessed = Math.max(0, Math.trunc(safeNumber(wsListenerState?.stats_json?.blocks_processed, 0)));

  return uptimeMs >= stableUptimeMs && blocksProcessed > 0;
}

export function summarizeRapidSwapCanonicalScan(options = {}) {
  const syncState = options.syncState || null;
  const plan = options.plan || buildRapidSwapCanonicalScanPlan({
    syncState,
    overlapBlocks: options.overlapBlocks,
    headMaxPages: options.headMaxPages,
    catchupMaxPages: options.catchupMaxPages
  });
  const headScan = options.headScan || {};
  const catchupScan = options.catchupScan || null;
  const overlapBlocks = Math.max(0, Math.trunc(safeNumber(options.overlapBlocks, 0)));
  const previousLastScannedHeight = Math.max(0, Math.trunc(safeNumber(syncState?.last_scanned_height, 0)));
  const previousStats = safeStats(syncState);
  const previousCatchupOriginHeight = Math.max(0, Math.trunc(safeNumber(previousStats.catchup_origin_height, 0)));
  const headStopBelowHeight = Math.max(0, Math.trunc(safeNumber(plan?.head?.stopBelowHeight, 0)));
  const headHighestHeight = Math.max(0, Math.trunc(safeNumber(headScan.highestHeight, 0)));
  const headLowestHeight = Math.max(0, Math.trunc(safeNumber(headScan.lowestHeight, 0)));
  const catchupHighestHeight = Math.max(0, Math.trunc(safeNumber(catchupScan?.highestHeight, 0)));
  const headReachedKnownRows = Boolean(headScan.stoppedEarly);
  const headLagging = headStopBelowHeight > 0
    && !Boolean(headScan.reachedStopHeight)
    && !headReachedKnownRows
    && Boolean(headScan.nextPageToken);

  const activeCatchupStopBelowHeight = Math.max(
    0,
    Math.trunc(
      safeNumber(
        plan?.catchup?.stopBelowHeight,
        previousStats.catchup_stop_below_height || previousStats.stop_below_height
      )
    )
  );
  const activeCatchupNextPageToken = safeString(
    plan?.catchup?.nextPageToken || previousStats.catchup_next_page_token || previousStats.next_page_token
  );
  const catchupReachedFloor = Boolean(catchupScan)
    ? activeCatchupStopBelowHeight === 0 || Boolean(catchupScan.reachedStopHeight)
    : false;
  const catchupLagging = Boolean(catchupScan)
    ? activeCatchupStopBelowHeight > 0 && !catchupReachedFloor && Boolean(catchupScan.nextPageToken)
    : false;
  const headSkippedForCatchupOnly = Boolean(plan?.catchup) && !plan?.head;

  // Check whether a finished catch-up scan actually joins contiguously with a
  // lagging head scan. If headScan.lowestHeight sits above the top of the
  // completed catch-up window, there is an unscanned gap between them: never
  // jump lastScannedHeight across that hole; promote headScan.nextPageToken
  // as the next catch-up cursor instead.
  const completedCatchupTopHeight = Math.max(
    previousLastScannedHeight,
    previousCatchupOriginHeight,
    catchupHighestHeight
  );
  const headMeetsCompletedCatchup = headLowestHeight > 0
    && completedCatchupTopHeight > 0
    && headLowestHeight <= completedCatchupTopHeight + 1;
  const promoteHeadAfterCatchup = Boolean(catchupScan)
    && catchupReachedFloor
    && headLagging
    && !headMeetsCompletedCatchup;

  let lagging = false;
  let catchupNextPageToken = '';
  let catchupStopBelowHeight = 0;
  let catchupOriginHeight = 0;

  if (catchupScan) {
    if (catchupLagging) {
      lagging = true;
      catchupNextPageToken = safeString(catchupScan.nextPageToken);
      catchupStopBelowHeight = activeCatchupStopBelowHeight;
      catchupOriginHeight = previousCatchupOriginHeight || catchupHighestHeight;
    } else if (promoteHeadAfterCatchup) {
      lagging = true;
      catchupNextPageToken = safeString(headScan.nextPageToken);
      catchupStopBelowHeight = Math.max(0, completedCatchupTopHeight - overlapBlocks);
      catchupOriginHeight = headHighestHeight;
    }
  } else if (headLagging) {
    lagging = true;
    catchupNextPageToken = safeString(headScan.nextPageToken);
    catchupStopBelowHeight = headStopBelowHeight;
    catchupOriginHeight = headHighestHeight;
  }

  const canAdvanceWatermarkToHead = headStopBelowHeight === 0
    || Boolean(headScan.reachedStopHeight)
    || headReachedKnownRows
    || (headLagging && catchupReachedFloor && headMeetsCompletedCatchup)
    || (headSkippedForCatchupOnly && catchupReachedFloor);

  const nextLastScannedHeight = canAdvanceWatermarkToHead
    ? Math.max(
        previousLastScannedHeight,
        headSkippedForCatchupOnly ? previousCatchupOriginHeight : headHighestHeight
      )
    : promoteHeadAfterCatchup
      ? Math.max(previousLastScannedHeight, completedCatchupTopHeight)
      : previousLastScannedHeight;

  return {
    lastScannedHeight: nextLastScannedHeight,
    lagging,
    stats: {
      stop_below_height: headStopBelowHeight,
      highest_height_seen: headHighestHeight,
      lowest_height_seen: headLowestHeight,
      reached_stop_height: Boolean(headScan.reachedStopHeight),
      lagging,
      next_page_token: catchupNextPageToken,
      catchup_next_page_token: catchupNextPageToken,
      catchup_stop_below_height: catchupStopBelowHeight,
      catchup_origin_height: catchupOriginHeight,
      catchup_highest_height_seen: catchupHighestHeight,
      catchup_lowest_height_seen: Math.max(0, Math.trunc(safeNumber(catchupScan?.lowestHeight, 0))),
      catchup_reached_stop_height: catchupReachedFloor,
      catchup_promoted_head: promoteHeadAfterCatchup,
      catchup_loaded_from_state: Boolean(plan?.catchup && activeCatchupNextPageToken),
      head_scanned_pages: Math.max(0, Math.trunc(safeNumber(headScan.scannedPages, 0))),
      head_scanned_actions: Math.max(0, Math.trunc(safeNumber(headScan.scannedActions, 0))),
      catchup_scanned_pages: Math.max(0, Math.trunc(safeNumber(catchupScan?.scannedPages, 0))),
      catchup_scanned_actions: Math.max(0, Math.trunc(safeNumber(catchupScan?.scannedActions, 0))),
      lagging_started_at: lagging
        ? safeString(previousStats.lagging_started_at) || new Date().toISOString()
        : null
    }
  };
}

export function mergeRapidSwapRowsByTxId(...groups) {
  const rowsByTxId = new Map();

  for (const group of groups) {
    for (const row of Array.isArray(group) ? group : []) {
      const txId = safeString(row?.tx_id);
      if (!txId) {
        continue;
      }
      rowsByTxId.set(txId, row);
    }
  }

  return [...rowsByTxId.values()];
}
