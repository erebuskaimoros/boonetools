import { withAdvisoryLock } from '../db/lock.js';
import { upsertRows } from '../db/sql.js';
import { config } from '../lib/config.js';
import {
  buildRapidSwapCanonicalScanPlan,
  fetchRapidSwapSourceStatus,
  fetchRapidSwapPriceIndex,
  fetchRapidSwapRows,
  getRapidSwapRateLimitCooldownMs,
  isRapidSwapRateLimitError,
  mergeRapidSwapRowsByTxId,
  resolveRapidSwapHint,
  shouldSkipRapidSwapCanonicalScanForHealthyListener,
  summarizeRapidSwapCanonicalScan
} from '../shared/rapid-swaps.js';
import { mergePendingCandidateBatches } from '../shared/rapid-swap-candidates.js';
import {
  advanceRapidSwapSyncWatermark,
  pruneResolvedRapidSwapCandidates,
  upsertRapidSwaps
} from '../db/rapid-swaps-store.js';
import { getThorNodeCoreSnapshot } from '../shared/thornode-core-snapshot.js';
import { repairRapidSwapBlockGap } from '../shared/rapid-swaps-ws.js';

const SYNC_KEY = 'rapid-swaps-canonical';
const FRESH_PENDING_CANDIDATE_RATIO = 0.75;
const LISTENER_HEARTBEAT_GRACE_MS = 3 * 60 * 1000;
const LISTENER_STABLE_UPTIME_MS = 10 * 60 * 1000;
const WS_RPC_GAP_REPAIR_MAX_BLOCKS = 150;
const CANDIDATE_PRUNE_DAYS = 7;
const DEFAULT_MAX_LIVE_CANDIDATE_LOOKUPS = 25;
const DEFAULT_CANDIDATE_LOOKUP_DELAY_MS = 150;
const RATE_LIMITED_CANDIDATE_RETRY_SECONDS = 60;

function sleepMs(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCandidateBackoffError(result) {
  const error = result?.error;
  return Boolean(
    result?.rateLimited
    || error?.name === 'ProviderCooldownError'
    || isRapidSwapRateLimitError(error)
  );
}

function hasCachedObservedTx(candidate) {
  const observed = candidate?.raw_hint?.observed_tx;
  if (!observed || typeof observed !== 'object') return false;
  return Number(observed.consensus_height || 0) > 0 || Boolean(observed?.observed_tx?.tx?.id);
}

function safeStats(syncState) {
  return syncState?.stats_json && typeof syncState.stats_json === 'object'
    ? syncState.stats_json
    : {};
}

function getSourceHeadHeight(sourceStatus) {
  return Math.max(
    0,
    Math.trunc(Number(sourceStatus?.midgard?.latest_swap_action?.height || 0))
  );
}

function getKnownSourceHeadHeight(syncState) {
  const stats = safeStats(syncState);
  return Math.max(
    Number(syncState?.last_scanned_height || 0),
    Number(stats.highest_height_seen || 0),
    Number(stats.source_status?.midgard?.latest_swap_action?.height || 0)
  );
}

function isSourceIdleForKnownHead(sourceStatus, syncState) {
  const sourceHeadHeight = getSourceHeadHeight(sourceStatus);
  if (sourceStatus?.status !== 'halted_idle' || sourceHeadHeight <= 0) {
    return false;
  }

  return getKnownSourceHeadHeight(syncState) >= sourceHeadHeight;
}

function mergeSourceStatusIntoStats(stats, sourceStatus, extra = {}) {
  return {
    ...(stats && typeof stats === 'object' ? stats : {}),
    ...(sourceStatus ? { source_status: sourceStatus } : {}),
    ...extra
  };
}

function computeRetryDelaySeconds(attempt) {
  const normalizedAttempt = Math.max(1, Math.trunc(attempt));
  return Math.min(30 * 60, 60 * Math.pow(2, Math.min(normalizedAttempt - 1, 5)));
}

async function insertJobRun(client, payload) {
  const { rows } = await client.query(
    `insert into rapid_swap_job_runs
      (job_name, started_at, status, error, stats_json)
     values ($1, $2, $3, $4, $5)
     returning id`,
    [
      payload.job_name,
      payload.started_at || new Date().toISOString(),
      payload.status,
      payload.error || null,
      payload.stats_json || {}
    ]
  );

  return String(rows[0].id);
}

async function completeJobRun(client, jobId, payload) {
  await client.query(
    `update rapid_swap_job_runs
     set finished_at = $2,
         status = $3,
         error = $4,
         stats_json = $5
     where id = $1`,
    [
      jobId,
      payload.finished_at || new Date().toISOString(),
      payload.status,
      payload.error || null,
      payload.stats_json || {}
    ]
  );
}

async function loadSyncState(client) {
  const { rows } = await client.query(
    `select sync_key, last_scanned_height, last_scanned_at, stats_json
     from rapid_swap_sync_state
     where sync_key = $1
     limit 1`,
    [SYNC_KEY]
  );

  return rows[0] || null;
}

async function saveSyncState(client, payload) {
  await upsertRows(client, 'rapid_swap_sync_state', [
    {
      sync_key: SYNC_KEY,
      last_scanned_height: Number(payload.last_scanned_height || 0),
      last_scanned_at: payload.last_scanned_at || new Date().toISOString(),
      stats_json: payload.stats_json || {}
    }
  ], {
    conflictColumns: ['sync_key'],
    jsonColumns: ['stats_json']
  });
}

async function loadWsListenerState(client) {
  const { rows } = await client.query(
    `select finished_at, status, stats_json
     from rapid_swap_job_runs
     where job_name = $1
     order by started_at desc
     limit 1`,
    ['rapid-swaps-ws-listener']
  );

  return rows[0] || null;
}

async function loadRecentRapidSwapTxIds(client, limit = 2000) {
  const { rows } = await client.query(
    `select tx_id
     from rapid_swaps
     order by action_date desc
     limit $1`,
    [Math.max(1, Math.trunc(Number(limit) || 2000))]
  );

  return new Set((rows || []).map((row) => String(row.tx_id || '')).filter(Boolean));
}

export function buildSchedulerScanPlan(syncState, wsListenerState, options = {}) {
  const nowMs = Number(options.nowMs ?? Date.now());
  const hasCanonicalState = Number(syncState?.last_scanned_height || 0) > 0;
  const canonicalLagging = Boolean(syncState?.stats_json?.lagging);
  const wsStats = wsListenerState?.stats_json && typeof wsListenerState.stats_json === 'object'
    ? wsListenerState.stats_json
    : {};
  const wsBlockStreamMode = wsStats.ws_mode === 'finalize_block_events';
  const wsLastBlock = Math.max(0, Math.trunc(Number(wsStats.last_block || 0)));
  const rawContiguousSince = Number(wsStats.contiguous_since_height);
  const wsContiguousSince = Number.isFinite(rawContiguousSince) && rawContiguousSince > 0
    ? Math.trunc(rawContiguousSince)
    : null;
  const rawContiguousThrough = Number(wsStats.contiguous_through_height);
  const wsContiguousThrough = Number.isFinite(rawContiguousThrough) && rawContiguousThrough > 0
    ? Math.trunc(rawContiguousThrough)
    : wsLastBlock;
  const lastScannedHeight = Math.max(0, Math.trunc(Number(syncState?.last_scanned_height || 0)));

  let wsGapFromHeight = 0;
  let wsGapToHeight = 0;
  let wsGapBlocks = 0;
  if (wsContiguousSince != null) {
    if (lastScannedHeight > 0 && wsContiguousSince > lastScannedHeight + 1) {
      wsGapFromHeight = lastScannedHeight + 1;
      wsGapToHeight = wsContiguousSince - 1;
      wsGapBlocks = wsGapToHeight - wsGapFromHeight + 1;
    }
  } else if (wsContiguousThrough > 0 && lastScannedHeight > 0 && wsContiguousThrough > lastScannedHeight) {
    wsGapFromHeight = lastScannedHeight + 1;
    wsGapToHeight = wsContiguousThrough;
    wsGapBlocks = wsContiguousThrough - lastScannedHeight;
  }

  const wsHealthy = shouldSkipRapidSwapCanonicalScanForHealthyListener(wsListenerState, {
    nowMs,
    heartbeatGraceMs: options.heartbeatGraceMs ?? LISTENER_HEARTBEAT_GRACE_MS,
    blockProgressGraceMs: options.blockProgressGraceMs ?? config.rapidSwapsListenerBlockStallMs,
    stableUptimeMs: options.stableUptimeMs ?? LISTENER_STABLE_UPTIME_MS
  });

  if (wsHealthy && (wsBlockStreamMode || (hasCanonicalState && !canonicalLagging))) {
    return {
      shouldScan: false,
      skipReason: 'listener_healthy',
      wsHealthy: true,
      wsBlockStreamMode,
      wsLastBlock,
      wsContiguousSince,
      wsContiguousThrough,
      wsGapFromHeight,
      wsGapToHeight,
      wsGapBlocks,
      nextScanAt: new Date(nowMs + (options.scanIntervalMs ?? config.rapidSwapsCanonicalScanIntervalMs)).toISOString(),
      head: null,
      catchup: null
    };
  }

  return buildRapidSwapCanonicalScanPlan({
    syncState,
    nowMs,
    overlapBlocks: options.overlapBlocks ?? config.rapidSwapsHeightOverlapBlocks,
    headMaxPages: options.headMaxPages ?? config.rapidSwapsMaxPages,
    catchupMaxPages: options.catchupMaxPages ?? config.rapidSwapsCatchupMaxPages,
    normalHeadPages: options.normalHeadPages ?? config.rapidSwapsNormalHeadPages,
    laggingHeadPages: options.laggingHeadPages ?? config.rapidSwapsLaggingHeadPages,
    catchupPages: options.catchupPages ?? config.rapidSwapsCatchupPages,
    scanIntervalMs: options.scanIntervalMs ?? config.rapidSwapsCanonicalScanIntervalMs
  });
}

async function loadPendingCandidates(client) {
  const now = new Date().toISOString();
  const batchSize = Math.max(1, config.rapidSwapsPendingCandidateBatch);
  const freshLimit = Math.max(1, Math.ceil(batchSize * FRESH_PENDING_CANDIDATE_RATIO));
  const agedLimit = Math.max(0, batchSize - freshLimit);

  const { rows: freshRows } = await client.query(
    `select *
     from rapid_swap_candidates
     where status = $1
       and next_retry_at <= $2
     order by observed_height desc, last_seen_at desc, first_seen_at desc
     limit $3`,
    [
      'pending',
      now,
      freshLimit
    ]
  );

  const { rows: agedRows } = agedLimit > 0
    ? await client.query(
        `select *
         from rapid_swap_candidates
         where status = $1
           and next_retry_at <= $2
         order by first_seen_at asc
         limit $3`,
        [
          'pending',
          now,
          agedLimit
        ]
      )
    : { rows: [] };

  const selected = mergePendingCandidateBatches([freshRows, agedRows], batchSize);
  if (selected.length >= batchSize) {
    return {
      now,
      candidates: selected
    };
  }

  const excludedHintKeys = selected.map((row) => String(row.hint_key || '')).filter(Boolean);
  const remainingLimit = Math.max(0, batchSize - selected.length);
  if (remainingLimit === 0) {
    return {
      now,
      candidates: selected
    };
  }

  const fillerQuery = excludedHintKeys.length > 0
    ? await client.query(
        `select *
         from rapid_swap_candidates
         where status = $1
           and next_retry_at <= $2
           and not (hint_key = any($3::text[]))
         order by observed_height desc, last_seen_at desc, first_seen_at asc
         limit $4`,
        [
          'pending',
          now,
          excludedHintKeys,
          remainingLimit
        ]
      )
    : { rows: [] };

  return {
    now,
    candidates: mergePendingCandidateBatches([selected, fillerQuery.rows], batchSize)
  };
}

async function countReadyPendingCandidates(client) {
  const { rows } = await client.query(
    `select count(*)::bigint as count
     from rapid_swap_candidates
     where status = $1
       and next_retry_at <= $2`,
    [
      'pending',
      new Date().toISOString()
    ]
  );

  return Number(rows[0]?.count) || 0;
}

export async function resolvePendingCandidates(client, priceIndex, options = {}) {
  const { now, candidates } = await loadPendingCandidates(client);
  const resolveHint = options.resolveRapidSwapHint || resolveRapidSwapHint;
  const maxLiveLookups = Math.max(
    1,
    Math.trunc(Number(options.maxLiveCandidateLookups ?? DEFAULT_MAX_LIVE_CANDIDATE_LOOKUPS))
  );
  const lookupDelayMs = Math.max(
    0,
    Math.trunc(Number(options.candidateLookupDelayMs ?? DEFAULT_CANDIDATE_LOOKUP_DELAY_MS))
  );

  const updates = [];
  const upsertRowsForRapidSwaps = [];
  let resolved = 0;
  let errored = 0;
  let deferred = 0;
  let liveLookups = 0;
  let rateLimited = false;

  for (const candidate of candidates || []) {
    const needsLiveLookup = !hasCachedObservedTx(candidate);
    if (needsLiveLookup && liveLookups >= maxLiveLookups) {
      break;
    }
    if (needsLiveLookup && liveLookups > 0 && lookupDelayMs > 0) {
      await sleepMs(lookupDelayMs);
    }
    if (needsLiveLookup) {
      liveLookups += 1;
    }

    const attempts = Number(candidate.attempts || 0) + 1;
    const result = await resolveHint(candidate, {
      priceIndex,
      observedAt: candidate.first_seen_at || now
    }).catch((resolveError) => ({
      row: null,
      hint: candidate,
      resolvedBy: '',
      error: resolveError
    }));

    const hint = result.hint || candidate;
    if (result.row) {
      upsertRowsForRapidSwaps.push(result.row);
      updates.push({
        hint_key: candidate.hint_key,
        status: 'resolved',
        attempts,
        tx_id: hint.tx_id || candidate.tx_id || '',
        memo: hint.memo || candidate.memo || '',
        source_address: hint.source_address || candidate.source_address || '',
        observed_height: Number(hint.observed_height || candidate.observed_height || 0),
        last_height: Number(hint.last_height || candidate.last_height || 0),
        last_seen_at: now,
        next_retry_at: now,
        resolved_tx_id: String(result.row.tx_id || ''),
        resolved_at: now,
        last_error: null,
        raw_hint: hint.raw_hint || candidate.raw_hint || {}
      });
      resolved += 1;
      continue;
    }

    if (isCandidateBackoffError(result)) {
      // Provider rate-limit or circuit-breaker cooldown: preserve the candidate's
      // attempt count and stop immediately so remaining rows do not pile onto
      // the tripped breaker.
      updates.push({
        hint_key: candidate.hint_key,
        status: 'pending',
        attempts: Number(candidate.attempts || 0),
        tx_id: hint.tx_id || candidate.tx_id || '',
        memo: hint.memo || candidate.memo || '',
        source_address: hint.source_address || candidate.source_address || '',
        observed_height: Number(hint.observed_height || candidate.observed_height || 0),
        last_height: Number(hint.last_height || candidate.last_height || 0),
        last_seen_at: now,
        next_retry_at: new Date(Date.now() + RATE_LIMITED_CANDIDATE_RETRY_SECONDS * 1000).toISOString(),
        resolved_tx_id: String(candidate.resolved_tx_id || ''),
        resolved_at: candidate.resolved_at || null,
        last_error: result.error?.message || 'THORNode provider cooling down; will retry candidate',
        raw_hint: hint.raw_hint || candidate.raw_hint || {}
      });
      deferred += 1;
      rateLimited = true;
      break;
    }

    if (result.terminal) {
      updates.push({
        hint_key: candidate.hint_key,
        status: 'error',
        attempts,
        tx_id: hint.tx_id || candidate.tx_id || '',
        memo: hint.memo || candidate.memo || '',
        source_address: hint.source_address || candidate.source_address || '',
        observed_height: Number(hint.observed_height || candidate.observed_height || 0),
        last_height: Number(hint.last_height || candidate.last_height || 0),
        last_seen_at: now,
        next_retry_at: now,
        resolved_tx_id: String(candidate.resolved_tx_id || ''),
        resolved_at: candidate.resolved_at || null,
        last_error: result.error?.message || 'Direct THORNode reconciliation shows this swap is not rapid',
        raw_hint: hint.raw_hint || candidate.raw_hint || {}
      });
      errored += 1;
      continue;
    }

    const shouldError = attempts >= Math.max(1, config.rapidSwapsMaxCandidateAttempts);
    updates.push({
      hint_key: candidate.hint_key,
      status: shouldError ? 'error' : 'pending',
      attempts,
      tx_id: hint.tx_id || candidate.tx_id || '',
      memo: hint.memo || candidate.memo || '',
      source_address: hint.source_address || candidate.source_address || '',
      observed_height: Number(hint.observed_height || candidate.observed_height || 0),
      last_height: Number(hint.last_height || candidate.last_height || 0),
      last_seen_at: now,
      next_retry_at: shouldError
        ? now
        : new Date(Date.now() + computeRetryDelaySeconds(attempts) * 1000).toISOString(),
      resolved_tx_id: String(candidate.resolved_tx_id || ''),
      resolved_at: candidate.resolved_at || null,
      last_error: result.error?.message || 'Unable to resolve rapid swap via tx, address, or recent scan',
      raw_hint: hint.raw_hint || candidate.raw_hint || {}
    });

    if (shouldError) {
      errored += 1;
    } else {
      deferred += 1;
    }
  }

  if (updates.length > 0) {
    await upsertRows(client, 'rapid_swap_candidates', updates, {
      conflictColumns: ['hint_key'],
      jsonColumns: ['raw_hint']
    });
  }

  return {
    pendingLoaded: (candidates || []).length,
    liveLookups,
    rateLimited,
    resolved,
    errored,
    deferred,
    upsertRows: upsertRowsForRapidSwaps
  };
}

export async function runRapidSwapsScheduler(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  const getCoreSnapshot = options.getThorNodeCoreSnapshot || getThorNodeCoreSnapshot;
  const fetchSourceStatus = options.fetchRapidSwapSourceStatus || fetchRapidSwapSourceStatus;
  const fetchPriceIndex = options.fetchRapidSwapPriceIndex || fetchRapidSwapPriceIndex;
  const fetchRows = options.fetchRapidSwapRows || fetchRapidSwapRows;
  const repairGap = options.repairRapidSwapBlockGap || repairRapidSwapBlockGap;
  const pruneCandidates = options.pruneResolvedRapidSwapCandidates || pruneResolvedRapidSwapCandidates;
  const advanceWatermark = options.advanceRapidSwapSyncWatermark || advanceRapidSwapSyncWatermark;

  return lockRunner('boonetools:rapid-swaps-scheduler', async (client) => {
    let jobId = '';
    let syncState = null;

    try {
      jobId = await insertJobRun(client, {
        job_name: 'rapid-swaps-recent-actions',
        status: 'running'
      });

      syncState = await loadSyncState(client);
      const wsListenerState = await loadWsListenerState(client);
      const scanPlan = buildSchedulerScanPlan(syncState, wsListenerState, options);
      let effectiveScanPlan = scanPlan;
      let sourceIdleStats = null;

      const readyPendingCount = await countReadyPendingCandidates(client);

      if (scanPlan.skipReason === 'listener_healthy') {
        const coreModel = await getCoreSnapshot({
          client,
          allowStale: true,
          cache: false
        }).catch(() => null);
        const wsLatestSwap = wsListenerState?.stats_json?.latest_swap_action || null;
        const sourceStatus = await fetchSourceStatus({
          coreSnapshot: coreModel,
          skipMidgardProbe: true,
          wsLatestSwapAction: wsLatestSwap
        }).catch(() => safeStats(syncState).source_status || null);

        let rpcGapRepair = null;
        let rpcGapRepairFailed = false;
        const lastScannedHeight = Math.max(0, Math.trunc(Number(syncState?.last_scanned_height || 0)));
        const wsLastBlock = scanPlan.wsLastBlock || 0;
        const wsContiguousSince = scanPlan.wsContiguousSince ?? null;
        const wsContiguousThrough = scanPlan.wsContiguousThrough || wsLastBlock;
        const wsGapFromHeight = scanPlan.wsGapFromHeight || 0;
        const wsGapToHeight = scanPlan.wsGapToHeight || 0;
        const wsGapBlocks = scanPlan.wsGapBlocks || 0;

        if (wsGapBlocks > 0 && wsGapFromHeight > 0 && wsGapToHeight >= wsGapFromHeight) {
          if (wsGapBlocks <= WS_RPC_GAP_REPAIR_MAX_BLOCKS) {
            rpcGapRepair = await repairGap(client, {
              fromHeight: wsGapFromHeight,
              toHeight: wsGapToHeight,
              maxBlocks: WS_RPC_GAP_REPAIR_MAX_BLOCKS
            }).catch((repairError) => ({ error: repairError?.message || String(repairError) }));
            if (rpcGapRepair?.error || rpcGapRepair?.truncated) {
              rpcGapRepairFailed = true;
            }
          } else {
            rpcGapRepair = {
              skipped: true,
              reason: 'gap_exceeds_max_blocks',
              fromHeight: wsGapFromHeight,
              toHeight: wsGapToHeight,
              gapBlocks: wsGapBlocks,
              maxBlocks: WS_RPC_GAP_REPAIR_MAX_BLOCKS
            };
          }
        }

        const nowIso = new Date().toISOString();
        if (wsContiguousThrough > 0 && !rpcGapRepairFailed) {
          await advanceWatermark(client, {
            height: wsContiguousThrough,
            observedAt: nowIso,
            sourceStatus,
            clearLagging: true
          }).catch(() => {});
        } else if (sourceStatus) {
          await saveSyncState(client, {
            last_scanned_height: lastScannedHeight,
            last_scanned_at: syncState?.last_scanned_at || nowIso,
            stats_json: mergeSourceStatusIntoStats(safeStats(syncState), sourceStatus)
          }).catch(() => {});
        }

        const candidatesPruned = await pruneCandidates(client, {
          olderThanDays: CANDIDATE_PRUNE_DAYS
        }).catch(() => 0);

        let pendingResolution = { pendingLoaded: 0, resolved: 0, deferred: 0, errored: 0, upsertRows: [] };
        if (readyPendingCount > 0) {
          const priceIndex = await fetchPriceIndex({
            coreSnapshot: coreModel,
            allowStaleCore: true
          });
          pendingResolution = await resolvePendingCandidates(client, priceIndex, {
            resolveRapidSwapHint: options.resolveRapidSwapHint,
            maxLiveCandidateLookups: options.maxLiveCandidateLookups,
            candidateLookupDelayMs: options.candidateLookupDelayMs
          });
          await upsertRapidSwaps(client, pendingResolution.upsertRows);
        }

        const payload = {
          job_name: 'rapid-swaps-recent-actions',
          finished_at: new Date().toISOString(),
          status: 'success',
          stats_json: {
            skipped: true,
            skip_reason: 'listener_healthy',
            next_scan_at: scanPlan.nextScanAt,
            pending_candidates_ready: readyPendingCount,
            pending_candidates_loaded: pendingResolution.pendingLoaded,
            candidates_resolved: pendingResolution.resolved,
            candidates_deferred: pendingResolution.deferred,
            candidates_errored: pendingResolution.errored,
            candidates_pruned: candidatesPruned,
            rapid_swaps_upserted: pendingResolution.upsertRows.length + Number(rpcGapRepair?.ingested || 0),
            ws_last_block: wsLastBlock,
            ws_contiguous_since_height: wsContiguousSince,
            ws_contiguous_through_height: wsContiguousThrough,
            ws_gap_blocks: wsGapBlocks,
            rpc_gap_repair: rpcGapRepair,
            source_status: sourceStatus
          }
        };

        await completeJobRun(client, jobId, payload);

        return {
          ok: true,
          stats: payload.stats_json
        };
      }

      if (!scanPlan.shouldScan && readyPendingCount === 0) {
        const payload = {
          job_name: 'rapid-swaps-recent-actions',
          finished_at: new Date().toISOString(),
          status: 'success',
          stats_json: {
            skipped: true,
            skip_reason: scanPlan.skipReason,
            next_scan_at: scanPlan.nextScanAt,
            pending_candidates_ready: readyPendingCount,
            source_status: safeStats(syncState).source_status || null
          }
        };

        await completeJobRun(client, jobId, payload);

        return {
          ok: true,
          stats: payload.stats_json
        };
      }

      let sourceStatus = null;
      let sourceStatusFresh = false;
      let coreModel = null;
      if (scanPlan.shouldScan) {
        if (scanPlan.skipReason === 'source_idle_catchup') {
          const stats = safeStats(syncState);
          sourceStatus = stats.source_status || null;
          sourceIdleStats = {
            source_idle_at: stats.source_idle_at || null,
            source_idle_until: stats.source_idle_until || null,
            source_idle_reason: stats.source_idle_reason || 'chain_halted_action_head_unchanged'
          };
        } else {
          coreModel = await getCoreSnapshot({
            client,
            allowStale: true,
            cache: false
          });
          sourceStatus = await fetchSourceStatus({ coreSnapshot: coreModel });
          sourceStatusFresh = true;
        }

        if (sourceStatus?.midgard?.status === 'rate_limited') {
          const now = new Date().toISOString();
          const rateLimitedUntil = new Date(Date.now() + config.rapidSwapsRateLimitCooldownMs).toISOString();
          const previousStats = safeStats(syncState);
          await saveSyncState(client, {
            last_scanned_height: Number(syncState?.last_scanned_height || 0),
            last_scanned_at: syncState?.last_scanned_at || now,
            stats_json: mergeSourceStatusIntoStats(previousStats, sourceStatus, {
              rate_limited_at: now,
              rate_limited_until: rateLimitedUntil,
              rate_limit_error: sourceStatus.midgard.error || 'Rapid swap provider rate limit'
            })
          });

          const payload = {
            job_name: 'rapid-swaps-recent-actions',
            finished_at: now,
            status: 'success',
            stats_json: {
              skipped: true,
              skip_reason: 'rate_limited',
              rate_limited_until: rateLimitedUntil,
              cooldown_seconds: Math.round(config.rapidSwapsRateLimitCooldownMs / 1000),
              pending_candidates_ready: readyPendingCount,
              source_status: sourceStatus
            }
          };

          await completeJobRun(client, jobId, payload);

          return {
            ok: true,
            stats: payload.stats_json
          };
        }

        if (sourceStatusFresh && readyPendingCount === 0 && isSourceIdleForKnownHead(sourceStatus, syncState)) {
          const now = new Date().toISOString();
          const sourceIdleUntil = new Date(Date.now() + config.rapidSwapsSourceIdleCooldownMs).toISOString();
          sourceIdleStats = {
            source_idle_at: now,
            source_idle_until: sourceIdleUntil,
            source_idle_reason: 'chain_halted_action_head_unchanged'
          };

          if (scanPlan.catchup) {
            effectiveScanPlan = {
              ...scanPlan,
              skipReason: 'source_idle_catchup',
              nextScanAt: '',
              head: null
            };
          } else {
            const previousStats = safeStats(syncState);
            await saveSyncState(client, {
              last_scanned_height: Number(syncState?.last_scanned_height || 0),
              last_scanned_at: now,
              stats_json: mergeSourceStatusIntoStats(previousStats, sourceStatus, sourceIdleStats)
            });

            const payload = {
              job_name: 'rapid-swaps-recent-actions',
              finished_at: now,
              status: 'success',
              stats_json: {
                skipped: true,
                skip_reason: 'source_idle',
                source_idle_until: sourceIdleUntil,
                cooldown_seconds: Math.round(config.rapidSwapsSourceIdleCooldownMs / 1000),
                pending_candidates_ready: readyPendingCount,
                source_status: sourceStatus
              }
            };

            await completeJobRun(client, jobId, payload);

            return {
              ok: true,
              stats: payload.stats_json
            };
          }
        }

        if (sourceIdleStats?.source_idle_until && !sourceStatus) {
          sourceStatus = safeStats(syncState).source_status || null;
        }
      }

      if (sourceIdleStats?.source_idle_until && !effectiveScanPlan.catchup && readyPendingCount === 0) {
        const now = new Date().toISOString();
        const previousStats = safeStats(syncState);
        await saveSyncState(client, {
          last_scanned_height: Number(syncState?.last_scanned_height || 0),
          last_scanned_at: now,
          stats_json: mergeSourceStatusIntoStats(previousStats, sourceStatus, sourceIdleStats)
        });

        const payload = {
          job_name: 'rapid-swaps-recent-actions',
          finished_at: now,
          status: 'success',
          stats_json: {
            skipped: true,
            skip_reason: 'source_idle',
            source_idle_until: sourceIdleStats.source_idle_until,
            cooldown_seconds: Math.round(config.rapidSwapsSourceIdleCooldownMs / 1000),
            pending_candidates_ready: readyPendingCount,
            source_status: sourceStatus
          }
        };

        await completeJobRun(client, jobId, payload);

        return {
          ok: true,
          stats: payload.stats_json
        };
      }

      coreModel ||= await getCoreSnapshot({
        client,
        allowStale: true,
        cache: false
      });
      const priceIndex = await fetchPriceIndex({ coreSnapshot: coreModel });

      const knownTxIds = await loadRecentRapidSwapTxIds(client);

      const pendingResolution = await resolvePendingCandidates(client, priceIndex, {
        resolveRapidSwapHint: options.resolveRapidSwapHint,
        maxLiveCandidateLookups: options.maxLiveCandidateLookups,
        candidateLookupDelayMs: options.candidateLookupDelayMs
      });
      await upsertRapidSwaps(client, pendingResolution.upsertRows);
      const candidatesPruned = await pruneCandidates(client, {
        olderThanDays: CANDIDATE_PRUNE_DAYS
      }).catch(() => 0);

      const headScan = effectiveScanPlan.shouldScan && effectiveScanPlan.head
        ? await fetchRows({
            maxPages: effectiveScanPlan.head.maxPages,
            knownTxIds,
            stopBelowHeight: effectiveScanPlan.head.stopBelowHeight,
            priceIndex
          })
        : null;

      const catchupScan = effectiveScanPlan.catchup
        && (!effectiveScanPlan.head || (headScan && !headScan.reachedStopHeight && !headScan.stoppedEarly))
        ? await fetchRows({
            maxPages: effectiveScanPlan.catchup.maxPages,
            nextPageToken: effectiveScanPlan.catchup.nextPageToken,
            stopBelowHeight: effectiveScanPlan.catchup.stopBelowHeight,
            priceIndex
          })
        : null;

      const canonicalRowsToUpsert = mergeRapidSwapRowsByTxId(
        headScan?.rows || [],
        catchupScan?.rows || []
      );
      await upsertRapidSwaps(client, canonicalRowsToUpsert);

      const scanSummary = headScan || catchupScan
        ? summarizeRapidSwapCanonicalScan({
            syncState,
            plan: effectiveScanPlan,
            overlapBlocks: config.rapidSwapsHeightOverlapBlocks,
            headScan,
            catchupScan
          })
        : null;

      if (scanSummary) {
        const statsExtra = sourceIdleStats?.source_idle_until
          ? {
              ...sourceIdleStats,
              rate_limited_until: null
            }
          : {
              source_idle_until: null,
              rate_limited_until: null
            };

        await saveSyncState(client, {
          last_scanned_height: Number(scanSummary.lastScannedHeight || 0),
          last_scanned_at: new Date().toISOString(),
          stats_json: mergeSourceStatusIntoStats(scanSummary.stats, sourceStatus, statsExtra)
        });
      }

      const { rows: pendingCountRows } = await client.query(
        `select count(*)::bigint as count
         from rapid_swap_candidates
         where status = $1`,
        ['pending']
      );
      const pendingCount = Number(pendingCountRows[0]?.count) || 0;

      const payload = {
        job_name: 'rapid-swaps-recent-actions',
        finished_at: new Date().toISOString(),
        status: 'success',
        stats_json: {
          pending_candidates_loaded: pendingResolution.pendingLoaded,
          candidates_resolved: pendingResolution.resolved,
          candidates_deferred: pendingResolution.deferred,
          candidates_errored: pendingResolution.errored,
          candidates_pruned: candidatesPruned,
          pending_candidates_remaining: pendingCount,
          skipped: !effectiveScanPlan.shouldScan,
          skip_reason: effectiveScanPlan.skipReason,
          next_scan_at: effectiveScanPlan.nextScanAt,
          scan_stop_below_height: effectiveScanPlan.head?.stopBelowHeight || 0,
          scan_head_budget_pages: effectiveScanPlan.head?.maxPages || 0,
          scan_catchup_budget_pages: effectiveScanPlan.catchup?.maxPages || 0,
          scan_reached_floor: Boolean(headScan?.reachedStopHeight),
          scan_lagging: Boolean(scanSummary?.lagging),
          highest_height_seen: headScan?.highestHeight || catchupScan?.highestHeight || 0,
          lowest_height_seen: headScan?.lowestHeight || catchupScan?.lowestHeight || 0,
          next_page_token: scanSummary?.stats?.next_page_token || '',
          scanned_pages: Number(headScan?.scannedPages || 0) + Number(catchupScan?.scannedPages || 0),
          scanned_actions: Number(headScan?.scannedActions || 0) + Number(catchupScan?.scannedActions || 0),
          catchup_scanned_pages: Number(catchupScan?.scannedPages || 0),
          catchup_scanned_actions: Number(catchupScan?.scannedActions || 0),
          rapid_swaps_upserted: pendingResolution.upsertRows.length + canonicalRowsToUpsert.length,
          observed_at: headScan?.observedAt || catchupScan?.observedAt || '',
          stopped_early: Boolean(headScan?.stoppedEarly),
          catchup_active: Boolean(effectiveScanPlan.catchup),
          catchup_reached_floor: Boolean(catchupScan?.reachedStopHeight),
          head_skipped_source_idle: Boolean(effectiveScanPlan.catchup && !effectiveScanPlan.head && sourceIdleStats?.source_idle_until),
          source_idle_until: sourceIdleStats?.source_idle_until || null,
          source_status: sourceStatus
        }
      };

      await completeJobRun(client, jobId, payload);

      return {
        ok: true,
        stats: payload.stats_json
      };
    } catch (error) {
      if (isRapidSwapRateLimitError(error)) {
        const cooldownMs = getRapidSwapRateLimitCooldownMs(error, config.rapidSwapsRateLimitCooldownMs);
        const rateLimitedAt = new Date().toISOString();
        const rateLimitedUntil = new Date(Date.now() + cooldownMs).toISOString();
        const previousStats = safeStats(syncState);

        await saveSyncState(client, {
          last_scanned_height: Number(syncState?.last_scanned_height || 0),
          last_scanned_at: syncState?.last_scanned_at || rateLimitedAt,
          stats_json: mergeSourceStatusIntoStats(previousStats, null, {
            rate_limited_at: rateLimitedAt,
            rate_limited_until: rateLimitedUntil,
            rate_limit_error: error.message || 'Rapid swap provider rate limit'
          })
        }).catch(() => {});

        const payload = {
          finished_at: rateLimitedAt,
          status: 'success',
          error: error.message || 'Rapid swap provider rate limit',
          stats_json: {
            skipped: true,
            skip_reason: 'rate_limited',
            rate_limited_until: rateLimitedUntil,
            cooldown_seconds: Math.round(cooldownMs / 1000)
          }
        };

        if (jobId) {
          await completeJobRun(client, jobId, payload).catch(() => {});
        }

        return {
          ok: true,
          stats: payload.stats_json
        };
      }

      if (jobId) {
        await completeJobRun(client, jobId, {
          finished_at: new Date().toISOString(),
          status: 'error',
          error: error.message || 'Failed to record rapid swaps'
        }).catch(() => {});
      }

      throw error;
    }
  });
}
