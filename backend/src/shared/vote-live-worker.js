import { config } from '../lib/config.js';
import { createDedicatedPgClient, pool } from '../db/pool.js';
import { runNodeVotesSummary } from '../jobs/node-votes-summary.js';
import { refreshPoolAnalysisReadModelOnly } from '../jobs/pool-analysis.js';
import { refreshAffiliatesReadModelOnly } from '../jobs/affiliates.js';
import { runPoolDislocationLiveSpot } from '../jobs/pool-dislocation-scheduler.js';
import { runStatusLiveScheduler } from '../jobs/status-live-scheduler.js';
import { ANALYTICS_READ_MODEL_KEYS } from './analytics-read-model-keys.js';
import { createAppLayerWakeHandler } from './app-layer-live-state.js';
import { CHAIN_HEAD_NOTIFY_CHANNEL } from './chain-headers.js';
import {
  WORK_WAKE_NOTIFY_CHANNEL,
  notifyModelReady
} from './live-events.js';
import {
  buildNodeVotesModelRevision,
  isStatusHaltMimirKey
} from './node-votes.js';
import {
  STATUS_CHURN_WAKE_KIND,
  createStatusChurnWakeHandler
} from './status-churn.js';
import {
  STATUS_IN_FLIGHT_WAKE_KIND,
  createStatusInFlightWakeHandler
} from './status-in-flight.js';
import {
  SUPPLY_WAKE_KIND,
  createSupplyWakeHandler
} from './supply.js';
import { STATUS_LIVE_MODEL_KEY } from './status-live.js';
import {
  TARGETED_THORNODE_CORE_FIELDS,
  refreshThorNodeCoreFields
} from './thornode-core-snapshot.js';

export const VOTE_LIVE_TRAILING_DEBOUNCE_MS = 1_500;
export const VOTE_LIVE_MAX_BATCH_AGE_MS = 5_000;
export const VOTE_LIVE_MIN_SPACING_MS = 5_000;
export const VOTE_LIVE_NODES_MIN_SPACING_MS = 15_000;
export const VOTE_LIVE_LOCK_RETRY_LIMIT = 3;
export const VOTE_LIVE_LOCK_RETRY_BACKOFF_MS = 600;
export const VOTE_LIVE_MAX_META_ITEMS = 20;
export const VOTE_LIVE_MIMIR_VERIFY_DELAY_MS = 35_000;
export const WORK_WAKE_PROBE_INTERVAL_MS = 30_000;
export const WORK_WAKE_PROBE_TIMEOUT_MS = 5_000;
export const WORK_WAKE_RECONNECT_MS = 3_000;
export const WORK_WAKE_UNLISTEN_TIMEOUT_MS = 1_500;
export const POOL_ANALYSIS_REFRESH_INTERVAL_MS = 30_000;
export const AFFILIATES_REFRESH_INTERVAL_MS = 30_000;
export const POOL_DISLOCATION_LIVE_SPOT_INTERVAL_MS = 60_000;
export const PERIODIC_STOP_TIMEOUT_MS = 5_000;

const HOUR_MS = 60 * 60 * 1000;
const ALLOWED_TARGET_FIELDS = new Set(TARGETED_THORNODE_CORE_FIELDS);
const HEAVY_NODE_FIELDS = new Set(['nodes', 'brune_nodes', 'version', 'network']);

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && Math.trunc(parsed) > 0 ? Math.trunc(parsed) : fallback;
}

function nonNegativeInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && Math.trunc(parsed) >= 0 ? Math.trunc(parsed) : fallback;
}

function normalizeStringList(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const list = [];
  for (const raw of values) {
    const value = String(raw || '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    list.push(value);
  }
  return list;
}

function normalizeExpectedMimirValues(input) {
  const map = new Map();
  if (!input) return map;
  const entries = input instanceof Map
    ? input.entries()
    : (typeof input === 'object' && !Array.isArray(input) ? Object.entries(input) : []);
  for (const [rawKey, rawValue] of entries) {
    const key = String(rawKey || '').trim().toUpperCase();
    if (!key || rawValue === undefined || rawValue === null) continue;
    const value = String(rawValue).trim();
    if (!value) continue;
    map.set(key, value);
  }
  return map;
}

function mimirMatchesExpectedValues(mimirPayload, expectedValues) {
  if (!mimirPayload || typeof mimirPayload !== 'object' || Array.isArray(mimirPayload)) {
    return null;
  }
  const actualByUpper = new Map();
  for (const [key, value] of Object.entries(mimirPayload)) {
    const normalized = String(key || '').trim().toUpperCase();
    if (normalized) actualByUpper.set(normalized, value);
  }
  for (const [key, expected] of expectedValues.entries()) {
    const actual = actualByUpper.get(key);
    if (expected === '-1') {
      if (actual !== undefined && actual !== null && String(actual).trim() !== '-1') {
        return false;
      }
      continue;
    }
    if (actual === undefined || actual === null || String(actual).trim() !== expected) {
      return false;
    }
  }
  return true;
}

function capList(iterable, limit = VOTE_LIVE_MAX_META_ITEMS) {
  const values = [...iterable];
  return {
    items: values.slice(0, limit),
    truncated: values.length > limit
  };
}

/**
 * Resolve the exact set of THORNode-only core snapshot fields that must be
 * refreshed for a committed `vote` work wake.
 */
export function resolveForceFieldsForVoteWake(wake = {}) {
  const fields = new Set();
  const keys = normalizeStringList(wake.keys);
  const eventKinds = normalizeStringList(
    Array.isArray(wake.eventKinds) ? wake.eventKinds : (Array.isArray(wake.kinds) ? wake.kinds : [])
  );
  const hasStatusHaltKey = Boolean(wake.statusHaltChanged)
    || keys.some((key) => isStatusHaltMimirKey(key));
  const versionFromFinalize = Boolean(
    wake.versionFromFinalizeBlock
    || wake.origin === 'finalize_block'
    || eventKinds.includes('set_version:finalize_block')
  );

  for (const kind of eventKinds) {
    const normalized = kind.toLowerCase();
    if (normalized === 'set_node_mimir') {
      fields.add('lastblock');
      fields.add('mimir');
      fields.add('node_mimirs');
    } else if (normalized === 'set_mimir') {
      fields.add('lastblock');
      fields.add('mimir');
      fields.add('node_mimirs');
      if (hasStatusHaltKey) fields.add('inbound_addresses');
    } else if (normalized.endsWith('upgrade')) {
      fields.add('lastblock');
      fields.add('upgrade_proposals');
    } else if (normalized === 'set_version' || normalized === 'set_version:finalize_block') {
      fields.add('lastblock');
      fields.add('nodes');
      fields.add('version');
      if (versionFromFinalize || normalized === 'set_version:finalize_block') {
        fields.add('upgrade_proposals');
      }
    } else if (
      kind === 'UpdateNodeAccountStatus'
      || normalized === 'updatenodeaccountstatus'
      || normalized === 'validator_updates'
    ) {
      fields.add('lastblock');
      fields.add('nodes');
      fields.add('brune_nodes');
      fields.add('version');
      fields.add('network');
    } else if (normalized === 'bond') {
      fields.add('lastblock');
      fields.add('nodes');
    } else if (normalized === 'brune_execute') {
      fields.add('lastblock');
      fields.add('brune_nodes');
    }
  }

  // Flag fallbacks when eventKinds were truncated or omitted.
  if (fields.size === 0) {
    if (wake.mimirChanged || wake.statusHaltChanged) {
      fields.add('lastblock');
      fields.add('mimir');
      fields.add('node_mimirs');
      if (hasStatusHaltKey) fields.add('inbound_addresses');
    }
    if (wake.upgradeChanged) {
      fields.add('lastblock');
      fields.add('upgrade_proposals');
    }
    if (wake.versionChanged) {
      fields.add('lastblock');
      fields.add('nodes');
      fields.add('version');
      if (versionFromFinalize) fields.add('upgrade_proposals');
    }
    if (wake.churnChanged) {
      fields.add('lastblock');
      fields.add('nodes');
      fields.add('brune_nodes');
      fields.add('version');
      fields.add('network');
    }
    if (wake.bondChanged) {
      fields.add('lastblock');
      fields.add('nodes');
    }
    if (wake.bruneChanged) {
      fields.add('lastblock');
      fields.add('brune_nodes');
    }
  } else if (hasStatusHaltKey && (eventKinds.some((k) => k.toLowerCase() === 'set_mimir') || wake.statusHaltChanged)) {
    fields.add('inbound_addresses');
  }

  return [...fields].filter((field) => ALLOWED_TARGET_FIELDS.has(field));
}

function createEmptyBatch(nowMs) {
  return {
    maxDirtyHeight: 0,
    dirtyFields: new Set(),
    keys: new Set(),
    nodes: new Set(),
    expectedMimirValues: new Map(),
    flags: {
      versionChanged: false,
      churnChanged: false,
      mimirChanged: false,
      protocolMimirChanged: false,
      statusHaltChanged: false,
      upgradeChanged: false,
      bondChanged: false,
      bruneChanged: false,
      truncated: false
    },
    isMimirVerify: false,
    hasNewProtocolWake: false,
    summaryDirty: false,
    firstDirtyAt: nowMs,
    lastDirtyAt: nowMs
  };
}

function buildStatusLiveRevision(statusResult, fallbackHeight) {
  const model = statusResult?.model;
  if (!model) return null;
  const generatedAt = model.generatedAt || model.publishedAt || null;
  if (!generatedAt) return null;
  const height = Number(fallbackHeight) || 0;
  const suffix = statusResult.runId ? `#${statusResult.runId}` : '';
  return `${generatedAt}#${height}${suffix}`;
}

function buildHistoryRevision(summaryModel) {
  const payload = summaryModel?.payload;
  const ts = summaryModel?.sourceUpdatedAt || summaryModel?.generatedAt || payload?.as_of || '';
  const height = Number(payload?.stats?.latest_height) || 0;
  const totalEvents = Number(payload?.stats?.total_vote_events) || 0;
  if (!ts) return null;
  return `${ts}#${height}#${totalEvents}`;
}

/**
 * Coalescing out-of-listener state machine for `kind: 'vote'` wakes (B4, H1, H7).
 */
export function createVoteLiveHandler(options = {}) {
  const enabled = options.enabled ?? config.voteLiveWakeEnabled;
  const trailingDebounceMs = nonNegativeInt(options.trailingDebounceMs, VOTE_LIVE_TRAILING_DEBOUNCE_MS);
  const maxBatchAgeMs = nonNegativeInt(options.maxBatchAgeMs, VOTE_LIVE_MAX_BATCH_AGE_MS);
  const minSpacingMs = nonNegativeInt(options.minSpacingMs, VOTE_LIVE_MIN_SPACING_MS);
  const minNodesSpacingMs = nonNegativeInt(options.minNodesSpacingMs, VOTE_LIVE_NODES_MIN_SPACING_MS);
  const lockRetryLimit = nonNegativeInt(options.lockRetryLimit, VOTE_LIVE_LOCK_RETRY_LIMIT);
  const lockRetryBackoffMs = nonNegativeInt(options.lockRetryBackoffMs, VOTE_LIVE_LOCK_RETRY_BACKOFF_MS);
  const mimirVerifyDelayMs = nonNegativeInt(options.mimirVerifyDelayMs, VOTE_LIVE_MIMIR_VERIFY_DELAY_MS);
  const maxFlushesPerHour = nonNegativeInt(
    options.maxFlushesPerHour,
    config.nodeVotesLiveMaxFlushesPerHour
  );

  const now = options.now || Date.now;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const sleepFn = options.sleepFn || ((ms) => new Promise((resolve) => {
    const handle = setTimeoutFn(resolve, ms);
    handle?.unref?.();
  }));
  const log = options.log || (() => {});

  const refreshCoreFieldsFn = options.refreshThorNodeCoreFields || refreshThorNodeCoreFields;
  const runSummaryFn = options.runNodeVotesSummary || runNodeVotesSummary;
  const runStatusLiveFn = options.runStatusLiveScheduler || runStatusLiveScheduler;
  const notifyModelReadyFn = options.notifyModelReady || notifyModelReady;
  const notifyClient = options.notifyClient !== undefined ? options.notifyClient : pool;

  let pendingBatch = null;
  let inFlightBatch = null;
  let inFlightPromise = null;
  let flushTimer = null;
  let mimirVerifyTimer = null;
  let pendingMimirVerify = null;
  let lastFlushAt = 0;
  let lastNodesFlushAt = 0;
  let stopped = false;
  let wakeArrivalSeq = 0;
  const flushAttemptTimestamps = [];

  const stats = {
    wakesReceived: 0,
    flushesStarted: 0,
    coreAttempts: 0,
    coreCommits: 0,
    coreLockSkips: 0,
    summaryCommits: 0,
    statusLiveCommits: 0,
    mimirVerifyScheduled: 0,
    budgetDeferred: 0,
    lastFlushError: null
  };

  function clearFlushTimer() {
    if (flushTimer != null) {
      clearTimeoutFn(flushTimer);
      flushTimer = null;
    }
  }

  function clearMimirVerifyTimer() {
    if (mimirVerifyTimer != null) {
      clearTimeoutFn(mimirVerifyTimer);
      mimirVerifyTimer = null;
    }
    pendingMimirVerify = null;
  }

  function pruneBudget(currentMs) {
    const cutoff = currentMs - HOUR_MS;
    while (flushAttemptTimestamps.length > 0 && flushAttemptTimestamps[0] <= cutoff) {
      flushAttemptTimestamps.shift();
    }
  }

  function hasHourlyBudget(currentMs) {
    if (maxFlushesPerHour <= 0) return false;
    pruneBudget(currentMs);
    return flushAttemptTimestamps.length < maxFlushesPerHour;
  }

  function recordBudgetAttempt() {
    const currentMs = now();
    pruneBudget(currentMs);
    flushAttemptTimestamps.push(currentMs);
    stats.coreAttempts += 1;
  }

  function nextBudgetOpenAt(currentMs) {
    pruneBudget(currentMs);
    if (flushAttemptTimestamps.length === 0) return currentMs;
    return flushAttemptTimestamps[0] + HOUR_MS;
  }

  function mergeIntoPending({
    height = 0,
    dirtyFields = [],
    keys = [],
    nodes = [],
    expectedMimirValues = null,
    flags = {},
    summaryDirty = false,
    preserveFirstDirtyAt = null,
    markWakeArrival = true,
    isMimirVerify = false,
    immediate = false
  }) {
    const currentMs = now();
    if (!pendingBatch) {
      pendingBatch = createEmptyBatch(preserveFirstDirtyAt ?? currentMs);
    } else if (preserveFirstDirtyAt != null) {
      pendingBatch.firstDirtyAt = Math.min(pendingBatch.firstDirtyAt, preserveFirstDirtyAt);
    }

    pendingBatch.maxDirtyHeight = Math.max(
      pendingBatch.maxDirtyHeight,
      Math.max(0, Math.trunc(Number(height) || 0))
    );
    for (const field of dirtyFields) {
      if (ALLOWED_TARGET_FIELDS.has(field)) {
        pendingBatch.dirtyFields.add(field);
      }
    }
    for (const key of keys) {
      const normalized = String(key || '').trim();
      if (normalized) pendingBatch.keys.add(normalized);
    }
    for (const node of nodes) {
      const normalized = String(node || '').trim();
      if (normalized) pendingBatch.nodes.add(normalized);
    }
    for (const [key, value] of normalizeExpectedMimirValues(expectedMimirValues).entries()) {
      // Preserve newer wake values when re-merging an older in-flight batch.
      if (markWakeArrival || !pendingBatch.expectedMimirValues.has(key)) {
        pendingBatch.expectedMimirValues.set(key, value);
      }
    }

    pendingBatch.flags.versionChanged = pendingBatch.flags.versionChanged || Boolean(flags.versionChanged);
    pendingBatch.flags.churnChanged = pendingBatch.flags.churnChanged || Boolean(flags.churnChanged);
    pendingBatch.flags.mimirChanged = pendingBatch.flags.mimirChanged || Boolean(flags.mimirChanged);
    pendingBatch.flags.protocolMimirChanged = pendingBatch.flags.protocolMimirChanged || Boolean(flags.protocolMimirChanged);
    pendingBatch.flags.statusHaltChanged = pendingBatch.flags.statusHaltChanged || Boolean(flags.statusHaltChanged);
    pendingBatch.flags.upgradeChanged = pendingBatch.flags.upgradeChanged || Boolean(flags.upgradeChanged);
    pendingBatch.flags.bondChanged = pendingBatch.flags.bondChanged || Boolean(flags.bondChanged);
    pendingBatch.flags.bruneChanged = pendingBatch.flags.bruneChanged || Boolean(flags.bruneChanged);
    pendingBatch.flags.truncated = pendingBatch.flags.truncated || Boolean(flags.truncated);
    if (isMimirVerify) {
      pendingBatch.isMimirVerify = !pendingBatch.hasNewProtocolWake;
    } else if (markWakeArrival) {
      if (flags.protocolMimirChanged) {
        pendingBatch.hasNewProtocolWake = true;
      }
      pendingBatch.isMimirVerify = false;
    }
    pendingBatch.summaryDirty = pendingBatch.summaryDirty || Boolean(summaryDirty);
    if (markWakeArrival) {
      pendingBatch.lastDirtyAt = immediate ? Math.max(0, currentMs - trailingDebounceMs) : currentMs;
    }
  }

  function partitionFlushFields(batch, currentMs) {
    const fields = [...batch.dirtyFields];
    if (fields.length === 0) return { eligible: [], deferred: [] };
    const wantsNodes = batch.dirtyFields.has('nodes');
    const nodesReady = lastNodesFlushAt === 0 || currentMs >= (lastNodesFlushAt + minNodesSpacingMs);
    if (!wantsNodes || nodesReady) {
      return { eligible: fields, deferred: [] };
    }
    // Nodes is inside its 15s cooldown: allow non-node fields (mimir/upgrades/inbound)
    // to flush at the 5s spacing without starving behind heavy /thorchain/nodes!
    const fastFields = fields.filter((field) => field !== 'lastblock' && !HEAVY_NODE_FIELDS.has(field));
    if (fastFields.length > 0) {
      const eligible = ['lastblock', ...fastFields];
      const deferred = ['lastblock', ...fields.filter((field) => HEAVY_NODE_FIELDS.has(field))];
      return { eligible, deferred };
    }
    return { eligible: [], deferred: fields };
  }

  function computeNextFlushDelayMs(currentMs) {
    if (!pendingBatch) return null;
    if (pendingBatch.dirtyFields.size === 0 && !pendingBatch.summaryDirty) return null;

    if (maxFlushesPerHour <= 0) {
      stats.budgetDeferred += 1;
      return null;
    }
    if (!hasHourlyBudget(currentMs)) {
      stats.budgetDeferred += 1;
      return Math.max(50, nextBudgetOpenAt(currentMs) - currentMs);
    }

    const trailingTarget = pendingBatch.lastDirtyAt + trailingDebounceMs;
    const maxAgeTarget = pendingBatch.firstDirtyAt + maxBatchAgeMs;
    const debounceTarget = Math.min(trailingTarget, maxAgeTarget);
    const generalReadyAt = lastFlushAt > 0 ? lastFlushAt + minSpacingMs : 0;

    const { eligible } = partitionFlushFields(pendingBatch, Math.max(currentMs, debounceTarget, generalReadyAt));
    if (eligible.length > 0 || pendingBatch.dirtyFields.size === 0) {
      return Math.max(0, Math.max(debounceTarget, generalReadyAt) - currentMs);
    }

    // Only heavy node fields are pending; wait for the 15s nodes cooldown.
    const nodesReadyAt = lastNodesFlushAt > 0 ? lastNodesFlushAt + minNodesSpacingMs : 0;
    return Math.max(0, Math.max(debounceTarget, generalReadyAt, nodesReadyAt) - currentMs);
  }

  function scheduleFlush() {
    if (stopped || !enabled || inFlightBatch || !pendingBatch) return;
    clearFlushTimer();
    const delayMs = computeNextFlushDelayMs(now());
    if (delayMs === null) return;
    flushTimer = setTimeoutFn(() => {
      flushTimer = null;
      runNextFlush().catch((error) => {
        stats.lastFlushError = error?.message || String(error);
        log(`Vote live flush error: ${stats.lastFlushError}`);
      });
    }, delayMs);
    flushTimer?.unref?.();
  }

  async function runCoreRefreshWithRetries(forceFields, minimumHeight) {
    let lastResult = null;
    for (let attempt = 0; attempt <= lockRetryLimit; attempt += 1) {
      if (stopped) {
        return {
          ok: false,
          skipped: true,
          committed: false,
          reason: 'stopped',
          refreshedFields: [],
          reusedFields: [],
          failedFields: forceFields
        };
      }
      if (!hasHourlyBudget(now())) {
        stats.budgetDeferred += 1;
        return {
          ok: false,
          skipped: true,
          committed: false,
          reason: 'hourly_budget_exhausted',
          refreshedFields: [],
          reusedFields: [],
          failedFields: forceFields
        };
      }
      recordBudgetAttempt();
      try {
        lastResult = await refreshCoreFieldsFn({
          forceFields,
          minimumHeight,
          notify: true
        });
      } catch (error) {
        stats.lastFlushError = error?.message || String(error);
        log(`Vote live core refresh failed: ${stats.lastFlushError}`);
        return {
          ok: false,
          skipped: false,
          committed: false,
          reason: 'error',
          error: stats.lastFlushError,
          refreshedFields: [],
          reusedFields: [],
          failedFields: forceFields
        };
      }

      if (lastResult?.skipped === true && lastResult?.reason === 'lock_not_acquired') {
        stats.coreLockSkips += 1;
        if (attempt < lockRetryLimit) {
          await sleepFn(lockRetryBackoffMs);
          continue;
        }
        return lastResult;
      }

      return lastResult;
    }

    return lastResult;
  }

  async function runSummaryWithRetries() {
    let lastResult = null;
    for (let attempt = 0; attempt <= lockRetryLimit; attempt += 1) {
      if (stopped) {
        return { ok: false, skipped: true, committed: false, reason: 'stopped' };
      }
      try {
        lastResult = await runSummaryFn({
          force: true,
          notify: false
        });
      } catch (error) {
        stats.lastFlushError = error?.message || String(error);
        log(`Vote live summary refresh failed: ${stats.lastFlushError}`);
        return {
          ok: false,
          skipped: false,
          committed: false,
          reason: 'error',
          error: stats.lastFlushError
        };
      }
      if (lastResult?.skipped === true && lastResult?.reason === 'lock_not_acquired') {
        if (attempt < lockRetryLimit) {
          await sleepFn(lockRetryBackoffMs);
          continue;
        }
      }
      return lastResult;
    }
    return lastResult;
  }

  async function runNextFlush() {
    if (stopped || !enabled || inFlightBatch || !pendingBatch) return null;

    const currentMs = now();
    if (!hasHourlyBudget(currentMs)) {
      stats.budgetDeferred += 1;
      scheduleFlush();
      return null;
    }

    const { eligible: fieldsToFlush, deferred: deferredFields } = partitionFlushFields(pendingBatch, currentMs);
    const runSummaryOnly = fieldsToFlush.length === 0 && pendingBatch.summaryDirty && deferredFields.length === 0;
    if (fieldsToFlush.length === 0 && !runSummaryOnly) {
      scheduleFlush();
      return null;
    }

    // Take snapshot of batch to execute; retain deferred fields (e.g. nodes in 15s cooldown) in pendingBatch.
    const capturedBatch = pendingBatch;
    const wakeSeqBeforeFlush = wakeArrivalSeq;
    const flushedFlags = {
      versionChanged: fieldsToFlush.includes('nodes') || fieldsToFlush.includes('version')
        ? capturedBatch.flags.versionChanged
        : false,
      churnChanged: fieldsToFlush.includes('nodes') || fieldsToFlush.includes('network')
        ? capturedBatch.flags.churnChanged
        : false,
      mimirChanged: capturedBatch.flags.mimirChanged,
      protocolMimirChanged: capturedBatch.flags.protocolMimirChanged,
      statusHaltChanged: capturedBatch.flags.statusHaltChanged,
      upgradeChanged: capturedBatch.flags.upgradeChanged,
      bondChanged: fieldsToFlush.includes('nodes') ? capturedBatch.flags.bondChanged : false,
      bruneChanged: fieldsToFlush.includes('brune_nodes') ? capturedBatch.flags.bruneChanged : false,
      truncated: capturedBatch.flags.truncated
    };

    if (deferredFields.length > 0) {
      const nextPending = createEmptyBatch(capturedBatch.firstDirtyAt);
      nextPending.maxDirtyHeight = capturedBatch.maxDirtyHeight;
      for (const field of deferredFields) nextPending.dirtyFields.add(field);
      for (const node of capturedBatch.nodes) nextPending.nodes.add(node);
      nextPending.flags.versionChanged = capturedBatch.flags.versionChanged;
      nextPending.flags.churnChanged = capturedBatch.flags.churnChanged;
      nextPending.flags.bondChanged = capturedBatch.flags.bondChanged;
      nextPending.flags.bruneChanged = capturedBatch.flags.bruneChanged;
      nextPending.flags.truncated = capturedBatch.flags.truncated;
      nextPending.lastDirtyAt = capturedBatch.lastDirtyAt;
      pendingBatch = nextPending;
    } else {
      pendingBatch = null;
    }

    inFlightBatch = {
      maxDirtyHeight: capturedBatch.maxDirtyHeight,
      fieldsToFlush,
      keys: new Set(capturedBatch.keys),
      nodes: new Set(capturedBatch.nodes),
      expectedMimirValues: new Map(capturedBatch.expectedMimirValues),
      flags: flushedFlags,
      isMimirVerify: Boolean(capturedBatch.isMimirVerify),
      firstDirtyAt: capturedBatch.firstDirtyAt
    };
    stats.flushesStarted += 1;
    lastFlushAt = currentMs;
    if (fieldsToFlush.includes('nodes') || fieldsToFlush.includes('brune_nodes')) {
      lastNodesFlushAt = currentMs;
    }

    const runPromise = (async () => {
      let coreResult = null;
      let summaryResult = null;
      let statusResult = null;
      let remainingDirtyFields = [];
      let retainedSummaryDirty = false;

      if (fieldsToFlush.length > 0) {
        coreResult = await runCoreRefreshWithRetries(fieldsToFlush, inFlightBatch.maxDirtyHeight);
        const refreshedSet = new Set(
          coreResult?.committed === true && Array.isArray(coreResult.refreshedFields)
            ? coreResult.refreshedFields
            : []
        );
        if (coreResult?.committed === true) {
          stats.coreCommits += 1;
        }
        // B4: Clear a field ONLY if refreshThorNodeCoreFields committed and returned it in refreshedFields.
        remainingDirtyFields = fieldsToFlush.filter((field) => !refreshedSet.has(field));
      }

      const substantiveRequested = fieldsToFlush.filter((field) => field !== 'lastblock');
      const substantiveRefreshed = coreResult?.committed === true
        && (
          substantiveRequested.length === 0
          || substantiveRequested.some((field) => coreResult.refreshedFields?.includes(field))
        );

      // Release boonetools:thornode-core lock BEFORE running runNodeVotesSummary({ force: true })
      // (guaranteed because refreshCoreFieldsFn already resolved and released its lock above).
      // Pure bond / bRUNE refreshes only need thornode-core:v1, not a Node Votes summary rebuild.
      const hasGovernanceSignal = Boolean(
        inFlightBatch.flags.mimirChanged
        || inFlightBatch.flags.statusHaltChanged
        || inFlightBatch.flags.upgradeChanged
        || inFlightBatch.flags.versionChanged
        || inFlightBatch.flags.churnChanged
      );
      const shouldRunSummary = runSummaryOnly || (substantiveRefreshed && hasGovernanceSignal);
      if (shouldRunSummary && !stopped) {
        summaryResult = await runSummaryWithRetries();
        const summaryCommitted = Boolean(
          summaryResult
          && summaryResult.committed === true
          && summaryResult.skipped !== true
          && summaryResult.reason !== 'preserved_last_good'
          && summaryResult.model
        );

        if (summaryCommitted) {
          stats.summaryCommits += 1;
          const summaryRevision = summaryResult.revision || buildNodeVotesModelRevision(summaryResult.model);
          const summaryHeight = Math.max(
            inFlightBatch.maxDirtyHeight || 0,
            Number(summaryResult.model?.payload?.stats?.latest_height) || 0,
            Number(coreResult?.height) || 0
          );
          const cappedKeys = capList(inFlightBatch.keys, VOTE_LIVE_MAX_META_ITEMS);
          const cappedNodes = capList(inFlightBatch.nodes, VOTE_LIVE_MAX_META_ITEMS);
          const historyRevision = buildHistoryRevision(summaryResult.model);
          const coreNodesRevision = (
            coreResult?.committed === true
            && (coreResult.refreshedFields?.includes('nodes') || coreResult.refreshedFields?.includes('version'))
          )
            ? coreResult.revision
            : (coreResult?.revision || null);

          if (summaryRevision) {
            await notifyModelReadyFn(notifyClient, {
              model: ANALYTICS_READ_MODEL_KEYS.nodeVotes,
              revision: summaryRevision,
              height: summaryHeight,
              committedAt: summaryResult.model.publishedAt || summaryResult.model.generatedAt || new Date(now()).toISOString(),
              meta: {
                keys: cappedKeys.items,
                nodes: cappedNodes.items,
                truncated: Boolean(inFlightBatch.flags.truncated || cappedKeys.truncated || cappedNodes.truncated),
                versionChanged: inFlightBatch.flags.versionChanged,
                churnChanged: inFlightBatch.flags.churnChanged,
                mimirChanged: inFlightBatch.flags.mimirChanged,
                statusHaltChanged: inFlightBatch.flags.statusHaltChanged,
                historyRevision,
                coreNodesRevision
              }
            });
          }
        } else {
          retainedSummaryDirty = true;
        }
      }

      if (
        !stopped
        && coreResult?.committed === true
        && (inFlightBatch.flags.statusHaltChanged || inFlightBatch.flags.churnChanged)
      ) {
        try {
          statusResult = await runStatusLiveFn();
          const statusCommitted = Boolean(
            statusResult
            && statusResult.ok === true
            && statusResult.skipped !== true
            && statusResult.model
          );
          if (statusCommitted) {
            stats.statusLiveCommits += 1;
            const statusHeight = Math.max(inFlightBatch.maxDirtyHeight || 0, Number(coreResult.height) || 0);
            const statusRevision = buildStatusLiveRevision(statusResult, statusHeight);
            const cappedKeys = capList(inFlightBatch.keys, VOTE_LIVE_MAX_META_ITEMS);
            if (statusRevision) {
              await notifyModelReadyFn(notifyClient, {
                model: STATUS_LIVE_MODEL_KEY,
                revision: statusRevision,
                height: statusHeight,
                committedAt: statusResult.model.publishedAt || statusResult.model.generatedAt || new Date(now()).toISOString(),
                meta: {
                  statusHaltChanged: inFlightBatch.flags.statusHaltChanged,
                  churnChanged: inFlightBatch.flags.churnChanged,
                  keys: cappedKeys.items,
                  truncated: Boolean(inFlightBatch.flags.truncated || cappedKeys.truncated)
                }
              });
            }
          }
        } catch (error) {
          stats.lastFlushError = error?.message || String(error);
          log(`Vote live status-live refresh failed: ${stats.lastFlushError}`);
        }
      }

      const hasNewProtocolWakePending = Boolean(pendingBatch?.flags?.protocolMimirChanged);

      // B4: Retain any unrefreshed fields (or un-committed summary) in pendingBatch
      // so safety-net timers or the next wake carry dirtiness forward cleanly.
      if (remainingDirtyFields.length > 0 || retainedSummaryDirty) {
        mergeIntoPending({
          height: inFlightBatch.maxDirtyHeight,
          dirtyFields: remainingDirtyFields,
          keys: inFlightBatch.keys,
          nodes: inFlightBatch.nodes,
          expectedMimirValues: inFlightBatch.expectedMimirValues,
          flags: inFlightBatch.flags,
          summaryDirty: retainedSummaryDirty,
          preserveFirstDirtyAt: inFlightBatch.firstDirtyAt,
          markWakeArrival: false
        });
      }

      if (!hasNewProtocolWakePending && needsProtocolMimirVerify(inFlightBatch, coreResult)) {
        scheduleMimirVerify(inFlightBatch);
      }

      return {
        coreResult,
        summaryResult,
        statusResult,
        remainingDirtyFields,
        retainedSummaryDirty
      };
    })().finally(() => {
      const hadNewWakeDuringFlight = wakeArrivalSeq > wakeSeqBeforeFlush;
      const hasDeferredPending = deferredFields.length > 0;
      inFlightBatch = null;
      inFlightPromise = null;
      // Schedule immediately if new wakes arrived mid-flight OR deferred node fields are waiting;
      // if only retry-exhausted/failed fields remain with no new wake, retain dirtiness in
      // pendingBatch and defer to the safety-net timers instead of spinning.
      if (!stopped && pendingBatch && (hadNewWakeDuringFlight || hasDeferredPending)) {
        scheduleFlush();
      }
    });

    inFlightPromise = runPromise;
    return runPromise;
  }

  function needsProtocolMimirVerify(batch, coreResult) {
    if (stopped || !enabled || mimirVerifyDelayMs <= 0) return false;
    if (!batch || batch.isMimirVerify) return false;
    if (!batch.flags.protocolMimirChanged) return false;
    if (!coreResult) return false;
    if (
      Array.isArray(coreResult.staleRejectedFields)
      && coreResult.staleRejectedFields.includes('mimir')
      && (!coreResult.committed || !Array.isArray(coreResult.refreshedFields) || !coreResult.refreshedFields.includes('mimir'))
    ) {
      return true;
    }
    if (coreResult.committed !== true) return false;
    if (!Array.isArray(coreResult.refreshedFields) || !coreResult.refreshedFields.includes('mimir')) {
      return false;
    }
    if (batch.expectedMimirValues && batch.expectedMimirValues.size > 0) {
      const matched = mimirMatchesExpectedValues(coreResult.mimir, batch.expectedMimirValues);
      if (matched !== null) {
        return !matched;
      }
    }
    if (!Array.isArray(coreResult.changedMimirKeys)) return false;
    const changedSet = new Set(
      coreResult.changedMimirKeys.map((key) => String(key || '').trim().toUpperCase()).filter(Boolean)
    );
    const wokenKeys = [...batch.keys]
      .map((key) => String(key || '').trim().toUpperCase())
      .filter(Boolean);
    if (wokenKeys.length > 0 && !batch.flags.truncated) {
      const haltKeys = batch.flags.statusHaltChanged
        ? wokenKeys.filter((key) => isStatusHaltMimirKey(key))
        : [];
      const targetKeys = haltKeys.length > 0 ? haltKeys : wokenKeys;
      return !targetKeys.some((key) => changedSet.has(key));
    }
    return changedSet.size === 0;
  }

  function scheduleMimirVerify(batch) {
    clearMimirVerifyTimer();
    const verifyFields = ['lastblock', 'mimir'];
    if (batch.flags.statusHaltChanged) {
      verifyFields.push('inbound_addresses');
    }
    const sourceHeight = Math.max(0, Number(batch.maxDirtyHeight) || 0);
    const targetHeight = sourceHeight > 0 ? sourceHeight + 1 : 0;
    pendingMimirVerify = {
      sourceHeight,
      targetHeight,
      dirtyFields: verifyFields,
      keys: new Set(batch.keys),
      nodes: new Set(batch.nodes),
      expectedMimirValues: new Map(batch.expectedMimirValues),
      flags: {
        versionChanged: false,
        churnChanged: false,
        mimirChanged: true,
        protocolMimirChanged: true,
        statusHaltChanged: Boolean(batch.flags.statusHaltChanged),
        upgradeChanged: false,
        bondChanged: false,
        bruneChanged: false,
        truncated: Boolean(batch.flags.truncated)
      }
    };
    stats.mimirVerifyScheduled += 1;
    log(
      `Vote live scheduled mimir verify in ${mimirVerifyDelayMs}ms (target height ${targetHeight || 'latest'}, keys: ${[...batch.keys].slice(0, 6).join(', ') || 'none'})`
    );
    mimirVerifyTimer = setTimeoutFn(() => {
      const verify = pendingMimirVerify;
      mimirVerifyTimer = null;
      pendingMimirVerify = null;
      if (stopped || !enabled || !verify) return;
      mergeIntoPending({
        height: verify.targetHeight,
        dirtyFields: verify.dirtyFields,
        keys: verify.keys,
        nodes: verify.nodes,
        expectedMimirValues: verify.expectedMimirValues,
        flags: verify.flags,
        summaryDirty: false,
        markWakeArrival: true,
        isMimirVerify: true,
        immediate: true
      });
      wakeArrivalSeq += 1;
      scheduleFlush();
    }, mimirVerifyDelayMs);
    mimirVerifyTimer?.unref?.();
  }

  function handleWake(wake = {}) {
    if (stopped || !enabled) return false;
    stats.wakesReceived += 1;
    const forceFields = resolveForceFieldsForVoteWake(wake);
    if (forceFields.length === 0) return false;

    const keys = normalizeStringList(wake.keys);
    const nodes = normalizeStringList(wake.nodes);
    const eventKinds = normalizeStringList(
      Array.isArray(wake.eventKinds) ? wake.eventKinds : (Array.isArray(wake.kinds) ? wake.kinds : [])
    );
    const hasStatusHalt = Boolean(wake.statusHaltChanged)
      || keys.some((key) => isStatusHaltMimirKey(key));
    const hasExplicitSetMimir = eventKinds.some((k) => k.toLowerCase() === 'set_mimir');
    const hasProtocolMimir = Boolean(wake.protocolMimirChanged)
      || hasExplicitSetMimir
      || (Boolean(wake.statusHaltChanged) && eventKinds.length === 0);

    let mergedKeys = keys;
    let mergedStatusHalt = hasStatusHalt;
    let mergedForceFields = forceFields;
    const mergedExpectedMimirValues = new Map();
    if (hasProtocolMimir && pendingMimirVerify) {
      const carried = pendingMimirVerify;
      clearMimirVerifyTimer();
      mergedKeys = normalizeStringList([...carried.keys, ...keys]);
      mergedStatusHalt = mergedStatusHalt || Boolean(carried.flags.statusHaltChanged);
      mergedForceFields = normalizeStringList([...carried.dirtyFields, ...forceFields]);
      for (const [key, value] of normalizeExpectedMimirValues(carried.expectedMimirValues).entries()) {
        mergedExpectedMimirValues.set(key, value);
      }
    }
    for (const [key, value] of normalizeExpectedMimirValues(wake.expectedMimirValues).entries()) {
      mergedExpectedMimirValues.set(key, value);
    }

    wakeArrivalSeq += 1;
    mergeIntoPending({
      height: wake.height,
      dirtyFields: mergedForceFields,
      keys: mergedKeys,
      nodes,
      expectedMimirValues: mergedExpectedMimirValues,
      flags: {
        versionChanged: Boolean(wake.versionChanged) || eventKinds.some((k) => k.toLowerCase().startsWith('set_version')),
        churnChanged: Boolean(wake.churnChanged) || eventKinds.some((k) => k === 'UpdateNodeAccountStatus' || k.toLowerCase() === 'validator_updates'),
        mimirChanged: Boolean(wake.mimirChanged) || eventKinds.some((k) => k === 'set_node_mimir' || k === 'set_mimir'),
        protocolMimirChanged: hasProtocolMimir,
        statusHaltChanged: mergedStatusHalt,
        upgradeChanged: Boolean(wake.upgradeChanged) || eventKinds.some((k) => k.toLowerCase().endsWith('upgrade')),
        bondChanged: Boolean(wake.bondChanged) || eventKinds.some((k) => k.toLowerCase() === 'bond'),
        bruneChanged: Boolean(wake.bruneChanged) || eventKinds.some((k) => k.toLowerCase() === 'brune_execute'),
        truncated: Boolean(wake.truncated)
      },
      summaryDirty: false,
      markWakeArrival: true
    });

    scheduleFlush();
    return true;
  }

  async function flushNow() {
    clearFlushTimer();
    if (inFlightPromise) await inFlightPromise;
    return runNextFlush();
  }

  function getState() {
    return {
      enabled,
      stopped,
      inFlight: inFlightBatch ? {
        maxDirtyHeight: inFlightBatch.maxDirtyHeight,
        fieldsToFlush: [...inFlightBatch.fieldsToFlush],
        keys: [...inFlightBatch.keys],
        nodes: [...inFlightBatch.nodes],
        flags: { ...inFlightBatch.flags }
      } : null,
      pendingBatch: pendingBatch ? {
        maxDirtyHeight: pendingBatch.maxDirtyHeight,
        dirtyFields: [...pendingBatch.dirtyFields],
        keys: [...pendingBatch.keys],
        nodes: [...pendingBatch.nodes],
        flags: { ...pendingBatch.flags },
        summaryDirty: pendingBatch.summaryDirty,
        firstDirtyAt: pendingBatch.firstDirtyAt,
        lastDirtyAt: pendingBatch.lastDirtyAt
      } : null,
      hourlyAttemptsUsed: (() => {
        pruneBudget(now());
        return flushAttemptTimestamps.length;
      })(),
      maxFlushesPerHour,
      stats: { ...stats }
    };
  }

  async function stop() {
    stopped = true;
    clearFlushTimer();
    clearMimirVerifyTimer();
    if (inFlightPromise) {
      await inFlightPromise.catch(() => {});
    }
  }

  return {
    handleWake,
    flushNow,
    getState,
    stop
  };
}

/**
 * Standalone PG LISTEN worker for `boonetools_work_wake` with built-in
 * `vote` and `app_layer` handlers plus non-overlapping periodic refresh loops
 * for Pool Analysis (30s DB-only) and Pool Dislocation live_spot (60s).
 */
export function createVoteLiveWorker(options = {}) {
  const createClient = options.createClient
    || (() => createDedicatedPgClient({ applicationName: 'boonetools-vote-live-worker' }));
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const setIntervalFn = options.setIntervalFn || setInterval;
  const clearIntervalFn = options.clearIntervalFn || clearInterval;
  const log = options.log || ((message) => console.log(`[vote-live-worker] ${message}`));

  const probeIntervalMs = positiveInt(options.probeIntervalMs, WORK_WAKE_PROBE_INTERVAL_MS);
  const probeTimeoutMs = positiveInt(options.probeTimeoutMs, WORK_WAKE_PROBE_TIMEOUT_MS);
  const reconnectMs = positiveInt(options.reconnectMs, WORK_WAKE_RECONNECT_MS);
  const unlistenTimeoutMs = positiveInt(options.unlistenTimeoutMs, WORK_WAKE_UNLISTEN_TIMEOUT_MS);
  const periodicStopTimeoutMs = positiveInt(options.periodicStopTimeoutMs, PERIODIC_STOP_TIMEOUT_MS);

  const liveModelHintsEnabled = options.liveModelHintsEnabled ?? config.liveModelHintsEnabled;
  const poolAnalysisRefreshIntervalMs = nonNegativeInt(
    options.poolAnalysisRefreshIntervalMs,
    POOL_ANALYSIS_REFRESH_INTERVAL_MS
  );
  const poolAnalysisRefreshEnabled = Boolean(
    options.poolAnalysisRefreshEnabled ?? liveModelHintsEnabled
  ) && poolAnalysisRefreshIntervalMs > 0;
  const refreshPoolAnalysisFn = options.refreshPoolAnalysisReadModelOnly || refreshPoolAnalysisReadModelOnly;

  const affiliatesRefreshIntervalMs = nonNegativeInt(
    options.affiliatesRefreshIntervalMs,
    AFFILIATES_REFRESH_INTERVAL_MS
  );
  const affiliatesRefreshEnabled = Boolean(
    options.affiliatesRefreshEnabled ?? liveModelHintsEnabled
  ) && affiliatesRefreshIntervalMs > 0;
  const refreshAffiliatesFn = options.refreshAffiliatesReadModelOnly || refreshAffiliatesReadModelOnly;

  const poolDislocationLiveSpotIntervalMs = nonNegativeInt(
    options.poolDislocationLiveSpotIntervalMs,
    POOL_DISLOCATION_LIVE_SPOT_INTERVAL_MS
  );
  const poolDislocationLiveSpotEnabled = Boolean(
    options.poolDislocationLiveSpotEnabled
      ?? (liveModelHintsEnabled && config.poolDislocationLiveSpotEnabled)
  ) && poolDislocationLiveSpotIntervalMs > 0;
  const runPoolDislocationLiveSpotFn = options.runPoolDislocationLiveSpot || runPoolDislocationLiveSpot;
  const statusInFlightEnabled = Boolean(
    options.statusInFlightEnabled ?? liveModelHintsEnabled
  );
  const statusChurnEnabled = Boolean(
    options.statusChurnEnabled ?? liveModelHintsEnabled
  );
  const supplyLiveEnabled = Boolean(
    options.supplyLiveEnabled ?? liveModelHintsEnabled
  );
  const chainHeadListening = statusInFlightEnabled || statusChurnEnabled;

  const handlersByKind = new Map();
  const voteHandler = options.voteHandler || createVoteLiveHandler({
    ...(options.voteHandlerOptions || {}),
    log
  });
  handlersByKind.set('vote', voteHandler);

  const appLayerHandler = options.appLayerHandler || createAppLayerWakeHandler({
    pool: options.appLayerPool || pool,
    logger: log,
    enabled: options.appLayerLiveWakeEnabled ?? config.appLayerLiveWakeEnabled,
    ...(options.setTimeoutFn ? { setTimeoutFn: options.setTimeoutFn } : {}),
    ...(options.clearTimeoutFn ? { clearTimeoutFn: options.clearTimeoutFn } : {}),
    ...(options.appLayerHandlerOptions || {})
  });
  handlersByKind.set('app_layer', appLayerHandler);

  const statusInFlightHandler = options.statusInFlightHandler || createStatusInFlightWakeHandler({
    enabled: statusInFlightEnabled,
    log,
    ...(options.setTimeoutFn ? { setTimeoutFn: options.setTimeoutFn } : {}),
    ...(options.clearTimeoutFn ? { clearTimeoutFn: options.clearTimeoutFn } : {}),
    ...(options.statusInFlightHandlerOptions || {})
  });
  handlersByKind.set(STATUS_IN_FLIGHT_WAKE_KIND, statusInFlightHandler);

  const statusChurnHandler = options.statusChurnHandler || createStatusChurnWakeHandler({
    enabled: statusChurnEnabled,
    log,
    ...(options.setTimeoutFn ? { setTimeoutFn: options.setTimeoutFn } : {}),
    ...(options.clearTimeoutFn ? { clearTimeoutFn: options.clearTimeoutFn } : {}),
    ...(options.statusChurnHandlerOptions || {})
  });
  handlersByKind.set(STATUS_CHURN_WAKE_KIND, statusChurnHandler);

  const supplyHandler = options.supplyHandler || createSupplyWakeHandler({
    enabled: supplyLiveEnabled,
    log,
    ...(options.setTimeoutFn ? { setTimeoutFn: options.setTimeoutFn } : {}),
    ...(options.clearTimeoutFn ? { clearTimeoutFn: options.clearTimeoutFn } : {}),
    ...(options.supplyHandlerOptions || {})
  });
  handlersByKind.set(SUPPLY_WAKE_KIND, supplyHandler);

  if (options.handlersByKind) {
    const entries = options.handlersByKind instanceof Map
      ? options.handlersByKind.entries()
      : Object.entries(options.handlersByKind);
    for (const [kind, handler] of entries) {
      if (kind && handler) handlersByKind.set(String(kind), handler);
    }
  }

  function createPeriodicTask({ name, intervalMs, enabled, run }) {
    let timer = null;
    let inFlight = null;
    let taskStopped = true;
    const stats = {
      name,
      enabled,
      intervalMs,
      runs: 0,
      errors: 0,
      lastError: null
    };

    function clearTaskTimer() {
      if (timer != null) {
        clearTimeoutFn(timer);
        timer = null;
      }
    }

    function scheduleNext() {
      if (taskStopped || !enabled || intervalMs <= 0 || timer != null || inFlight) return;
      timer = setTimeoutFn(() => {
        timer = null;
        runTick();
      }, intervalMs);
      timer?.unref?.();
    }

    function runTick() {
      if (taskStopped || !enabled || inFlight) return inFlight;
      stats.runs += 1;
      const promise = Promise.resolve()
        .then(() => run())
        .catch((error) => {
          stats.errors += 1;
          stats.lastError = error?.message || String(error);
          log(`Periodic task "${name}" failed: ${stats.lastError}`);
          return null;
        })
        .finally(() => {
          inFlight = null;
          if (!taskStopped) {
            scheduleNext();
          }
        });
      inFlight = promise;
      return promise;
    }

    function startTask() {
      if (!enabled || intervalMs <= 0) return;
      taskStopped = false;
      scheduleNext();
    }

    function stopTask() {
      taskStopped = true;
      clearTaskTimer();
      return inFlight;
    }

    function getState() {
      return {
        ...stats,
        running: Boolean(inFlight),
        scheduled: timer != null,
        stopped: taskStopped
      };
    }

    return {
      name,
      enabled,
      intervalMs,
      start: startTask,
      stop: stopTask,
      getState
    };
  }

  const periodicTasks = [
    createPeriodicTask({
      name: 'pool-analysis-read-model',
      intervalMs: poolAnalysisRefreshIntervalMs,
      enabled: poolAnalysisRefreshEnabled,
      run: () => refreshPoolAnalysisFn()
    }),
    createPeriodicTask({
      name: 'affiliates-read-model',
      intervalMs: affiliatesRefreshIntervalMs,
      enabled: affiliatesRefreshEnabled,
      run: () => refreshAffiliatesFn()
    }),
    createPeriodicTask({
      name: 'pool-dislocation-live-spot',
      intervalMs: poolDislocationLiveSpotIntervalMs,
      enabled: poolDislocationLiveSpotEnabled,
      run: () => runPoolDislocationLiveSpotFn()
    })
  ];

  let sessionSeq = 0;
  let activeSession = null;
  let connecting = null;
  let reconnectTimer = null;
  let probeTimer = null;
  let stopped = true;

  function clearTimers() {
    if (reconnectTimer != null) clearTimeoutFn(reconnectTimer);
    if (probeTimer != null) clearIntervalFn(probeTimer);
    reconnectTimer = null;
    probeTimer = null;
  }

  function detachSessionListeners(session) {
    const client = session?.client;
    if (!client) return;
    if (session.onNotification) client.removeListener?.('notification', session.onNotification);
    if (session.onError) client.removeListener?.('error', session.onError);
    if (session.onEnd) client.removeListener?.('end', session.onEnd);
  }

  function closeClient(client, { forceDestroy = false } = {}) {
    if (!client) return;
    if (forceDestroy) {
      try {
        client.connection?.stream?.destroy?.();
      } catch {
        // Ignore stream destruction errors.
      }
    }
    if (typeof client.end === 'function' && typeof client.release !== 'function') {
      try {
        Promise.resolve(client.end()).catch(() => {});
      } catch {
        // Ignore synchronous close errors.
      }
    } else if (typeof client.release === 'function') {
      try {
        client.release(true);
      } catch {
        // Ignore double-release errors.
      }
    }
  }

  function teardownSession(session, { forceDestroy = false } = {}) {
    if (!session) return;
    session.closed = true;
    session.probing = false;
    detachSessionListeners(session);
    if (activeSession === session) {
      activeSession = null;
    }
    closeClient(session.client, { forceDestroy });
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer != null) return;
    reconnectTimer = setTimeoutFn(() => {
      reconnectTimer = null;
      connect().catch(() => {});
    }, reconnectMs);
    reconnectTimer?.unref?.();
  }

  function handleSessionDrop(session, reasonMessage, { forceDestroy = false } = {}) {
    if (!session || session.closed) return;
    log(reasonMessage);
    teardownSession(session, { forceDestroy });
    scheduleReconnect();
  }

  function dispatchWakePayload(rawPayload) {
    let payload;
    try {
      payload = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
    } catch {
      return false;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    const kind = String(payload.kind || '').trim();
    if (!kind) return false;
    const handler = handlersByKind.get(kind);
    if (!handler) return false;
    try {
      if (typeof handler === 'function') {
        handler(payload);
      } else if (typeof handler.handleWake === 'function') {
        handler.handleWake(payload);
      } else if (typeof handler.handle === 'function') {
        handler.handle(payload);
      } else {
        return false;
      }
      return true;
    } catch (error) {
      log(`Work wake handler "${kind}" failed: ${error?.message || error}`);
      return false;
    }
  }

  function dispatchChainHeadPayload(rawPayload) {
    if (!chainHeadListening) return false;
    let payload;
    try {
      payload = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
    } catch {
      return false;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    let handled = false;
    if (statusInFlightEnabled && statusInFlightHandler) {
      try {
        handled = Boolean(statusInFlightHandler.handleHead?.(payload)) || handled;
      } catch (error) {
        log(`Chain head in-flight handler failed: ${error?.message || error}`);
      }
    }
    if (statusChurnEnabled && statusChurnHandler) {
      try {
        handled = Boolean(statusChurnHandler.handleHead?.(payload)) || handled;
      } catch (error) {
        log(`Chain head churn handler failed: ${error?.message || error}`);
      }
    }
    return handled;
  }

  async function probeSession() {
    if (stopped || !activeSession || activeSession.closed || !activeSession.ready || activeSession.probing) {
      return null;
    }
    const session = activeSession;
    session.probing = true;
    let timeoutHandle = null;
    let timedOut = false;

    const queryPromise = Promise.resolve().then(() => session.client.query('select 1'));
    queryPromise.catch(() => {});
    session.probePromise = queryPromise;

    try {
      await Promise.race([
        queryPromise,
        new Promise((_, reject) => {
          timeoutHandle = setTimeoutFn(() => {
            timedOut = true;
            reject(new Error(`Work wake LISTEN probe timed out after ${probeTimeoutMs}ms`));
          }, probeTimeoutMs);
        })
      ]);
      if (activeSession === session && !session.closed) {
        session.probing = false;
      }
      return true;
    } catch (error) {
      if (activeSession === session && !session.closed) {
        handleSessionDrop(
          session,
          `Work wake LISTEN probe failed: ${error?.message || error}`,
          { forceDestroy: timedOut }
        );
      }
      return false;
    } finally {
      if (timeoutHandle != null) clearTimeoutFn(timeoutHandle);
      if (session.probePromise === queryPromise) session.probePromise = null;
    }
  }

  async function connect() {
    if (stopped || activeSession) return;
    if (connecting) return connecting;

    connecting = (async () => {
      const session = {
        id: ++sessionSeq,
        client: null,
        closed: false,
        ready: false,
        probing: false,
        probePromise: null,
        onNotification: null,
        onError: null,
        onEnd: null
      };
      try {
        const client = await createClient();
        if (stopped) {
          closeClient(client);
          return;
        }
        session.client = client;
        session.onNotification = (message) => {
          if (stopped || session.closed || activeSession !== session) return;
          if (message?.channel === WORK_WAKE_NOTIFY_CHANNEL) {
            dispatchWakePayload(message.payload);
          } else if (message?.channel === CHAIN_HEAD_NOTIFY_CHANNEL) {
            dispatchChainHeadPayload(message.payload);
          }
        };
        session.onError = (error) => {
          if (session.closed) return;
          handleSessionDrop(session, `Work wake LISTEN connection error: ${error?.message || error}`);
        };
        session.onEnd = () => {
          if (session.closed) return;
          handleSessionDrop(session, 'Work wake LISTEN connection ended');
        };

        client.on?.('notification', session.onNotification);
        client.on?.('error', session.onError);
        client.on?.('end', session.onEnd);

        if (typeof client.connect === 'function' && typeof client.release !== 'function' && !client._connected) {
          await client.connect();
        }
        if (stopped || session.closed) {
          teardownSession(session);
          return;
        }

        activeSession = session;
        await client.query(`listen ${WORK_WAKE_NOTIFY_CHANNEL}`);
        if (chainHeadListening) {
          await client.query(`listen ${CHAIN_HEAD_NOTIFY_CHANNEL}`);
        }
        if (stopped || session.closed || activeSession !== session) {
          teardownSession(session);
          return;
        }
        session.ready = true;
        const channels = chainHeadListening
          ? `${WORK_WAKE_NOTIFY_CHANNEL}, ${CHAIN_HEAD_NOTIFY_CHANNEL}`
          : WORK_WAKE_NOTIFY_CHANNEL;
        log(`Listening on ${channels} (handlers: ${[...handlersByKind.keys()].join(', ')})`);
      } catch (error) {
        teardownSession(session);
        if (!stopped) {
          log(`Unable to connect work wake LISTEN client: ${error?.message || error}`);
          scheduleReconnect();
        }
      } finally {
        connecting = null;
      }
    })();

    return connecting;
  }

  async function start() {
    if (!stopped) return;
    stopped = false;
    await connect();
    if (stopped) return;
    probeTimer = setIntervalFn(() => {
      probeSession().catch(() => {});
    }, probeIntervalMs);
    probeTimer?.unref?.();
    const activePeriodic = [];
    for (const task of periodicTasks) {
      task.start();
      if (task.enabled && task.intervalMs > 0) {
        activePeriodic.push(`${task.name}@${Math.round(task.intervalMs / 1000)}s`);
      }
    }
    if (activePeriodic.length > 0) {
      log(`Started periodic live tasks: ${activePeriodic.join(', ')}`);
    }
  }

  async function stop() {
    stopped = true;
    clearTimers();
    const session = activeSession;
    activeSession = null;

    const periodicInFlight = [];
    for (const task of periodicTasks) {
      const pending = task.stop();
      if (pending) periodicInFlight.push(pending);
    }

    const handlerStops = [];
    for (const handler of handlersByKind.values()) {
      if (typeof handler?.stop === 'function') {
        handlerStops.push(Promise.resolve().then(() => handler.stop()).catch(() => {}));
      }
    }

    if (session && !session.closed && session.client) {
      session.closed = true;
      detachSessionListeners(session);
      let timeoutHandle = null;
      let timedOut = false;
      try {
        if (session.ready) {
          const unlistenChannels = chainHeadListening
            ? [WORK_WAKE_NOTIFY_CHANNEL, CHAIN_HEAD_NOTIFY_CHANNEL]
            : [WORK_WAKE_NOTIFY_CHANNEL];
          const unlisten = (async () => {
            if (session.probePromise) {
              await session.probePromise.catch(() => {});
            }
            for (const channel of unlistenChannels) {
              if (timedOut) break;
              try {
                await session.client.query(`unlisten ${channel}`);
              } catch {
                // Best-effort cleanup on shutdown.
              }
            }
          })();
          unlisten.catch(() => {});
          await Promise.race([
            unlisten,
            new Promise((resolve) => {
              timeoutHandle = setTimeoutFn(() => {
                timedOut = true;
                resolve();
              }, unlistenTimeoutMs);
            })
          ]);
        }
      } finally {
        if (timeoutHandle != null) clearTimeoutFn(timeoutHandle);
        closeClient(session.client, { forceDestroy: timedOut });
      }
    }

    await Promise.allSettled(handlerStops);

    if (periodicInFlight.length > 0) {
      let periodicTimeoutHandle = null;
      try {
        await Promise.race([
          Promise.allSettled(periodicInFlight),
          new Promise((resolve) => {
            periodicTimeoutHandle = setTimeoutFn(resolve, periodicStopTimeoutMs);
            periodicTimeoutHandle?.unref?.();
          })
        ]);
      } finally {
        if (periodicTimeoutHandle != null) clearTimeoutFn(periodicTimeoutHandle);
      }
    }
  }

  function registerHandler(kind, handler) {
    const normalized = String(kind || '').trim();
    if (!normalized || !handler) {
      throw new Error('Handler kind and implementation are required');
    }
    handlersByKind.set(normalized, handler);
  }

  function getPeriodicState() {
    return Object.fromEntries(periodicTasks.map((task) => [task.name, task.getState()]));
  }

  return {
    start,
    stop,
    probeSession,
    dispatchWakePayload,
    dispatchChainHeadPayload,
    registerHandler,
    handlersByKind,
    voteHandler,
    appLayerHandler,
    statusInFlightHandler,
    statusChurnHandler,
    supplyHandler,
    getPeriodicState,
    isConnected: () => Boolean(activeSession && !activeSession.closed)
  };
}
