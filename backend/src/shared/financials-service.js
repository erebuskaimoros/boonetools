import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DAY_SECONDS, appendFinancialsLivePoint, buildFinancialsPoints, buildLiveFinancialsPoint, daySeconds, financialsWindow, utcDay } from '../../../shared/financials/model.js';
import { createFinancialLiveBucketStore, fetchFinancialBondDay, fetchFinancialHistory } from './financials-history.js';
import { createProviderServices } from '../../../shared/provider-services.js';
import { isProviderRateLimitError } from '../../../shared/provider-policy.js';

const CACHE_VERSION = 1;
const REFRESH_MS = 5 * 60_000;
const RECENT_CLOSE_WINDOW_MS = 60 * 60_000;
const RECENT_CLOSE_REFRESH_MS = 15 * 60_000;
const YESTERDAY_REFRESH_MS = 6 * 60 * 60_000;
const TWO_DAY_REFRESH_MS = 24 * 60 * 60_000;
const RETRY_MS = 60 * 60_000;
export const WS_LIVE_REFRESH_MS = 10_000;
export const LIVE_REFRESH_MS = 30_000;
export const LIVE_BOND_REFRESH_MS = 5 * 60_000;
export const LIVE_BOND_MAX_CARRY_AGE_MS = 30 * 60_000;

function resolveBondAsOf(bond, fallbackMs) {
  if (!bond?.activeBondE8) return null;
  const parsed = Date.parse(bond.bondAsOf || bond.fetchedAt || '');
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  const ts = Number(bond.timestamp);
  if (Number.isFinite(ts) && ts > 0) return new Date(ts * 1000).toISOString();
  return Number.isFinite(fallbackMs) ? new Date(fallbackMs).toISOString() : null;
}

function carryForwardSameDayBond(previousLive, dayStart, nowMs, maxCarryAgeMs = LIVE_BOND_MAX_CARRY_AGE_MS) {
  if (!previousLive || previousLive.from !== dayStart || !previousLive.bond?.activeBondE8) {
    return { bond: undefined, bondAsOf: null };
  }
  const bondAsOf = previousLive.bondAsOf || resolveBondAsOf(previousLive.bond);
  const bondAsOfMs = bondAsOf ? Date.parse(bondAsOf) : NaN;
  if (!Number.isFinite(bondAsOfMs) || nowMs - bondAsOfMs > maxCarryAgeMs || bondAsOfMs > nowMs + 60_000) {
    return { bond: undefined, bondAsOf: null };
  }
  return { bond: previousLive.bond, bondAsOf };
}

// Completed UTC days only settle briefly after midnight. Refresh yesterday
// every 15m during the first UTC hour, then every 6h; refresh today-2d at most
// once per 24h (folded into yesterday's count=2 span when due).
export function shouldRefreshCompletedFinancialDay(seconds, entry, windowTo, nowMs) {
  if (!entry) return true;
  const fetchedAt = Number(entry.fetchedAt) || 0;
  const sinceFetch = nowMs - fetchedAt;
  if (seconds === windowTo - 86400) {
    const sinceClose = nowMs - windowTo * 1000;
    const ttl = sinceClose < RECENT_CLOSE_WINDOW_MS ? RECENT_CLOSE_REFRESH_MS : YESTERDAY_REFRESH_MS;
    return sinceFetch >= ttl;
  }
  if (seconds === windowTo - 2 * 86400) {
    return sinceFetch >= TWO_DAY_REFRESH_MS;
  }
  return false;
}

function isAbortOrTimeoutError(error) {
  return Boolean(error) && (
    error.name === 'AbortError'
    || error.code === 'ABORT_ERR'
    || /aborted|timed out|timeout/i.test(String(error.message || ''))
  );
}

function archiveFloorDayFromEarliestMs(earliestMs) {
  if (!Number.isFinite(earliestMs) || earliestMs <= 0) return null;
  const floorDaySec = Math.floor(earliestMs / 1000 / DAY_SECONDS) * DAY_SECONDS - DAY_SECONDS;
  return floorDaySec > 0 ? utcDay(floorDaySec) : null;
}

export function createFinancialsService({ cacheDir, fetchImpl, requestJson, readRewardAccounting,
  readClosingBlock, readLiveBond, readLiveTotalBond, readTotalBondAtHeight, totalBondSeed,
  readArchiveFloor, readWsLive, liveBuckets,
  now = Date.now, requestSpacingMs = 650, rpcConcurrency = 3 } = {}) {
  const sharedLiveBuckets = liveBuckets || createFinancialLiveBucketStore();
  const publicRequest = createProviderServices({ defaults: { fetchImpl, timeoutMs: 60_000,
    headers: { Accept: 'application/json', 'x-client-id': 'BooneTools-Financials' } } });
  const request = requestJson || ((path, { service = 'midgard' } = {}) => publicRequest(service, path));
  const seedTotalBonds = totalBondSeed?.days && typeof totalBondSeed.days === 'object' ? totalBondSeed.days : {};
  const seedTotalBondLastDay = typeof totalBondSeed?.lastDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(totalBondSeed.lastDay)
    ? totalBondSeed.lastDay : null;
  let cache = { version: CACHE_VERSION, swaps: {}, earnings: {}, bonds: {}, totalBonds: {} };
  let providerQueue = Promise.resolve();
  let archiveAnchorQueue = Promise.resolve();
  let lastRequestAt = 0;
  let cooldownUntil = 0;
  let archiveAnchorCooldownUntil = 0;
  let health = null;
  let healthExpires = 0;
  let wsHeadSec = 0;
  let historyPromise = null;
  let historyError = '';
  let bondPromise = null;
  let totalBondPromise = null;
  let livePromise = null;
  let liveBondPromise = null;
  let live = null;
  let liveExpires = 0;
  let midgardLiveExpires = 0;
  let liveError = '';
  let liveBondError = '';
  let rewardAccounting = {};
  let accountingPromise = null;
  let accountingError = '';
  let accountingUpdatedAt = null;
  const activeBondDays = new Set();
  const activeTotalBondDays = new Set();
  let stopped = false;
  let archiveFloor = null;
  let liveArchiveFloorMs = null;
  let archiveFailures = 0;
  let archiveFailureNewestDay = null;
  let bondError = '';
  const pendingDays = new Set();
  const failedDays = new Map();
  const pendingTotalBondDays = new Set();
  const failedTotalBondDays = new Map();
  let stateEpoch = 1;
  let lastDigestEpoch = 0;
  let lastDigestDay = 0;
  let lastRevisionDigest = '';
  let revisionSeq = 0;
  let currentModelRevision = '';
  const touchState = () => { stateEpoch++; };
  const cacheFile = cacheDir && path.join(cacheDir, 'history-v1.json');
  const ready = (async () => {
    if (!cacheFile) return;
    try {
      const stored = JSON.parse(await readFile(cacheFile, 'utf8'));
      if (stored.version === CACHE_VERSION && stored.swaps && stored.earnings && stored.bonds) {
        cache = {
          ...stored,
          totalBonds: stored.totalBonds && typeof stored.totalBonds === 'object' ? stored.totalBonds : {}
        };
        if (typeof stored.archiveFloor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(stored.archiveFloor)) {
          archiveFloor = stored.archiveFloor;
        }
      }
    } catch { /* A missing or invalid local cache can be rebuilt. */ }
  })();
  let saveQueue = Promise.resolve();
  function save() {
    if (!cacheFile) return Promise.resolve();
    const body = JSON.stringify(cache);
    saveQueue = saveQueue.catch(() => {}).then(async () => {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(`${cacheFile}.tmp`, body);
      await rename(`${cacheFile}.tmp`, cacheFile);
    }).catch((error) => { console.warn(`Financials local cache: ${error.message}`); });
    return saveQueue;
  }

  function getJson(path, { service = 'midgard', lane = 'history' } = {}) {
    if (service === 'rpc') {
      if (stopped) return Promise.reject(new Error('Financials collector stopped'));
      // The shared RPC dispatcher owns per-provider pacing and cooldowns.
      // A Midgard pause must not pause otherwise healthy RPC partners.
      return request(path, { service, lane }).catch((error) => {
        error.archiveUnavailable ||= /no archive|version does not exist|height.*not available/i.test(`${error.message} ${error.body || ''}`);
        throw error;
      });
    }
    const runMidgard = () => {
      const start = providerQueue.catch(() => {}).then(async () => {
        if (stopped) throw new Error('Financials collector stopped');
        if (now() < cooldownUntil) throw new Error('History provider is cooling down; retry later');
        if (lane === 'archive' && now() < archiveAnchorCooldownUntil) {
          throw Object.assign(new Error('Archive anchor provider is cooling down; retry later'), {
            skipProvider: true,
            retryAt: new Date(archiveAnchorCooldownUntil).toISOString()
          });
        }
        const delay = Math.max(0, lastRequestAt + requestSpacingMs - now());
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        lastRequestAt = now();
      });
      providerQueue = start;
      return start.then(async () => {
        try { return await request(path, { service, lane }); }
        catch (error) {
          if (isProviderRateLimitError(error) || String(error.providerKey || '').startsWith('global:')) {
            cooldownUntil = Math.max(now() + RETRY_MS, Date.parse(error.blockedUntil) || 0);
          } else if (lane === 'archive' && isAbortOrTimeoutError(error)) {
            archiveAnchorCooldownUntil = Math.max(archiveAnchorCooldownUntil, now() + RETRY_MS);
          }
          error.archiveUnavailable ||= /no archive|version does not exist|height.*not available/i.test(`${error.message} ${error.body || ''}`);
          throw error;
        }
      });
    };
    if (lane === 'archive') {
      // Serialize Midgard /actions anchor lookups (concurrency 1) so a slow or
      // timing-out historical scan cannot fan out into parallel bulk aborts.
      const serialized = archiveAnchorQueue.catch(() => {}).then(runMidgard);
      archiveAnchorQueue = serialized;
      return serialized;
    }
    return runMidgard();
  }

  function historyIsFresh(window) {
    // When WS intraday owns live liveness, only poll Midgard /health when a
    // completed UTC day actually needs acquisition or settlement refresh.
    if (!readWsLive && now() >= healthExpires) return false;
    const currentNow = now();
    for (const kind of ['swaps', 'earnings']) {
      for (let seconds = window.from; seconds < window.to; seconds += 86400) {
        if (shouldRefreshCompletedFinancialDay(seconds, cache[kind][seconds], window.to, currentNow)) return false;
      }
    }
    return true;
  }

  async function fillHistory(window) {
    if (historyIsFresh(window)) return;
    // Share fills across tabs and ranges. Re-check after an earlier fill finishes.
    while (historyPromise) await historyPromise.catch(() => {});
    if (historyIsFresh(window)) return;
    const work = async () => {
      if (now() >= healthExpires) {
        health = await getJson('/health');
        if (!Number(health?.lastAggregated?.timestamp)) throw new Error('History source watermark is unavailable');
        healthExpires = now() + REFRESH_MS;
      }
      const currentNow = now();
      for (const kind of ['swaps', 'earnings']) {
        const missing = [];
        for (let seconds = window.from; seconds < window.to; seconds += 86400) {
          if (shouldRefreshCompletedFinancialDay(seconds, cache[kind][seconds], window.to, currentNow)) missing.push(seconds);
        }
        if (!missing.length) continue;
        // Each contiguous missing span is at most 400 intervals per provider call.
        let first = missing[0];
        for (let index = 0; index < missing.length; index++) {
          if (index + 1 < missing.length && missing[index + 1] === missing[index] + 86400) continue;
          await fetchFinancialHistory(kind, {
            from: first, to: missing[index] + 86400, getJson,
            // Earnings include every pool. Small pages avoid multi-megabyte
            // responses and retain progress if the archive times out later.
            pageSize: kind === 'earnings' ? 60 : 400,
            async onPage(rows) {
              for (const row of rows) {
                if (Number(row.endTime) <= Number(health.lastAggregated.timestamp)) {
                  cache[kind][row.startTime] = { row, fetchedAt: now() };
                  touchState();
                }
              }
              await save();
            }
          });
          first = missing[index + 1];
        }
      }
      await save();
    };
    const current = work();
    historyPromise = current;
    try { await current; } finally { if (historyPromise === current) historyPromise = null; }
  }

  function queueLiveBond(snapshot) {
    if (liveBondPromise || snapshot.through <= snapshot.from || stopped) return;
    const nowMs = now();
    const bondAsOfMs = snapshot.bondAsOf ? Date.parse(snapshot.bondAsOf) : NaN;
    const hasFreshBond = Boolean(snapshot.bond?.activeBondE8)
      && Number.isFinite(bondAsOfMs)
      && nowMs - bondAsOfMs < LIVE_BOND_REFRESH_MS
      && bondAsOfMs <= nowMs + 60_000;
    if (hasFreshBond) return;
    const targetDay = snapshot.from;
    liveBondPromise = (async () => {
      let resolved;
      if (typeof readLiveBond === 'function') {
        const coreBond = await readLiveBond({ from: snapshot.from, to: snapshot.through }).catch(() => null);
        if (coreBond?.activeBondE8) resolved = coreBond;
      }
      if (!resolved) {
        resolved = await fetchFinancialBondDay(snapshot.from, {
          getJson: (path, options) => getJson(path, { ...options, lane: 'live' }),
          head: health?.lastAggregated, to: snapshot.through, readClosingBlock
        });
      }
      if (resolved && !resolved.totalBondE8 && typeof readLiveTotalBond === 'function') {
        const liveTotal = await readLiveTotalBond().catch(() => null);
        if (liveTotal?.totalBondE8) {
          resolved = { ...resolved, totalBondE8: liveTotal.totalBondE8 };
        }
      }
      return resolved;
    })().then((bond) => {
      if (live?.from === targetDay) {
        const bondAsOf = resolveBondAsOf(bond, now());
        live.bond = bond;
        live.bondAsOf = bondAsOf;
        liveBondError = '';
        touchState();
      }
    }).catch((error) => {
      if (live?.from === targetDay) {
        liveBondError = error.message;
        const carried = carryForwardSameDayBond(live, targetDay, now());
        if (!carried.bond) {
          delete live.bond;
          live.bondAsOf = null;
        }
        touchState();
      }
    }).finally(() => { liveBondPromise = null; });
  }

  async function refreshLive(dayStart, { forceWs = false } = {}) {
    // In-progress data is memory-only. It must never become a cached closing
    // day, especially across UTC midnight or a dev-server restart.
    if (live?.from !== dayStart) {
      live = { from: dayStart, through: dayStart, mode: typeof readWsLive === 'function' ? 'ws-live' : 'midgard-5m' };
      sharedLiveBuckets.pruneBefore(dayStart);
      liveExpires = 0;
      midgardLiveExpires = 0;
      liveError = '';
      liveBondError = '';
      touchState();
    }
    if (livePromise) { await livePromise; return refreshLive(dayStart, { forceWs }); }
    const startedAt = now();
    if (!forceWs && startedAt < liveExpires) return;
    liveExpires = startedAt + (typeof readWsLive === 'function' ? WS_LIVE_REFRESH_MS : LIVE_REFRESH_MS);
    const work = async () => {
      try {
        if (typeof readWsLive === 'function') {
          const ws = await readWsLive({ dayStart, now: now() }).catch(() => null);
          if (ws && ws.from === dayStart && ws.through >= dayStart) {
            if (Number(ws.headSec) > 0) wsHeadSec = Math.max(wsHeadSec, Number(ws.headSec));
            const carried = carryForwardSameDayBond(live, dayStart, now());
            const nextHeight = Number.isSafeInteger(ws.throughHeight) && ws.throughHeight > 0 ? ws.throughHeight : null;
            const prevHeight = Number.isSafeInteger(live.throughHeight) && live.throughHeight > 0 ? live.throughHeight : null;
            const nextEmissionsHeight = ws.emissionsAsOfHeight ?? ws.rewardAccounting?.emissionsAsOfHeight ?? null;
            if (ws.through > dayStart && ws.swaps && ws.earnings) {
              const heightAllowsUpdate = live.mode !== 'ws-live'
                || nextHeight === null
                || prevHeight === null
                || nextHeight >= prevHeight;
              if (heightAllowsUpdate) {
                live = {
                  from: dayStart,
                  through: ws.through,
                  throughHeight: nextHeight,
                  throughTime: ws.throughTime || new Date(ws.through * 1000).toISOString(),
                  mode: 'ws-live',
                  emissionsAsOfHeight: nextEmissionsHeight,
                  swaps: ws.swaps,
                  earnings: ws.earnings,
                  rewardAccounting: ws.rewardAccounting || null,
                  ...(carried.bond ? { bond: carried.bond, bondAsOf: carried.bondAsOf } : {}),
                  source: 'ws-block-ledger'
                };
                if (carried.bond) liveBondError = '';
                touchState();
              }
            } else {
              live = {
                ...live,
                from: dayStart,
                through: live.through > dayStart ? live.through : dayStart,
                throughHeight: nextHeight ?? live.throughHeight ?? null,
                throughTime: ws.throughTime ?? live.throughTime ?? null,
                mode: 'ws-live',
                emissionsAsOfHeight: nextEmissionsHeight ?? live.emissionsAsOfHeight ?? null,
                ...(carried.bond ? { bond: carried.bond, bondAsOf: carried.bondAsOf } : { bond: undefined, bondAsOf: null }),
                source: 'ws-block-ledger'
              };
              touchState();
            }
            liveError = '';
            liveExpires = startedAt + WS_LIVE_REFRESH_MS;
            queueLiveBond(live);
            return;
          }
          // M3: Never accelerate Midgard fallback acquisition to WS cadence when WS
          // coverage fails; keep Midgard fallback strictly on its 30s cadence.
          if (now() < midgardLiveExpires) {
            liveExpires = Math.min(midgardLiveExpires, startedAt + WS_LIVE_REFRESH_MS);
            return;
          }
        }
        midgardLiveExpires = now() + LIVE_REFRESH_MS;
        liveExpires = typeof readWsLive === 'function' ? startedAt + WS_LIVE_REFRESH_MS : midgardLiveExpires;
        const latest = await getJson('/health', { lane: 'live' });
        const indexed = Number(latest?.lastAggregated?.timestamp);
        if (!Number.isFinite(indexed) || indexed < dayStart) throw new Error('Today is not indexed yet');
        health = latest;
        healthExpires = now() + REFRESH_MS;
        const through = Math.min(dayStart + 86400, Math.floor(Math.min(indexed, now() / 1000) / 300) * 300);
        const carried = carryForwardSameDayBond(live, dayStart, now());
        if (through > dayStart && (through > live.through || live.mode !== 'midgard-5m' || !live.swaps)) {
          const totals = await sharedLiveBuckets.acquire(dayStart, through, {
            getJson: (path, options) => getJson(path, { ...options, lane: 'live' }),
            retainFrom: dayStart
          });
          live = {
            from: dayStart,
            through,
            throughHeight: null,
            throughTime: new Date(through * 1000).toISOString(),
            mode: 'midgard-5m',
            emissionsAsOfHeight: null,
            ...totals,
            ...(carried.bond ? { bond: carried.bond, bondAsOf: carried.bondAsOf } : {})
          };
          if (carried.bond) liveBondError = '';
          touchState();
        } else if (live.mode !== 'midgard-5m') {
          live = {
            ...live,
            mode: 'midgard-5m',
            throughHeight: null,
            ...(carried.bond ? { bond: carried.bond, bondAsOf: carried.bondAsOf } : { bond: undefined, bondAsOf: null })
          };
          touchState();
        }
        liveError = '';
        queueLiveBond(live);
      } catch (error) { liveError = error.message; touchState(); }
    };
    livePromise = work();
    try { await livePromise; } finally { livePromise = null; }
  }

  function isBelowArchiveFloor(day) {
    if (archiveFloor && day <= archiveFloor) return true;
    if (liveArchiveFloorMs !== null && (daySeconds(day) + DAY_SECONDS) * 1000 <= liveArchiveFloorMs) return true;
    return false;
  }

  async function syncArchiveFloor() {
    if (typeof readArchiveFloor !== 'function' || stopped) return;
    const floor = await readArchiveFloor().catch(() => null);
    const earliestMs = Number(floor?.earliestBlockTimeMs ?? floor);
    if (!Number.isFinite(earliestMs) || earliestMs <= 0) return;
    liveArchiveFloorMs = earliestMs;
    // If a deeper archive RPC is added later, clear any older persisted floor so
    // backfill resumes automatically without manual cache edits.
    if (archiveFloor && (daySeconds(archiveFloor) + DAY_SECONDS) * 1000 > earliestMs) {
      archiveFloor = null;
      delete cache.archiveFloor;
      await save();
    }
    for (const day of [...pendingDays]) {
      if (isBelowArchiveFloor(day)) pendingDays.delete(day);
    }
    for (const day of [...failedDays.keys()]) {
      if (isBelowArchiveFloor(day)) failedDays.delete(day);
    }
    touchState();
  }

  function hasDeferredFailedBondDay() {
    for (const [day, retryAt] of failedDays.entries()) {
      if (retryAt > now() && !cache.bonds[day] && !isBelowArchiveFloor(day)) return true;
    }
    return false;
  }

  function queueBonds(points) {
    let hasEligibleMissingDay = false;
    for (const point of [...points].reverse()) {
      if (point.incomeRune === null || cache.bonds[point.day] || isBelowArchiveFloor(point.day)) continue;
      hasEligibleMissingDay = true;
      if (activeBondDays.has(point.day) || (failedDays.get(point.day) || 0) > now()) continue;
      pendingDays.add(point.day);
    }
    if (!hasEligibleMissingDay && !pendingDays.size && !activeBondDays.size && !hasDeferredFailedBondDay()) {
      if (bondError) { bondError = ''; touchState(); }
    }
    // Every new bond day starts with a Midgard action anchor. Pause new days
    // when that source is cooling down; already-started RPC work is independent.
    if (bondPromise || !pendingDays.size || stopped || cooldownUntil > now() || archiveAnchorCooldownUntil > now()) return;
    const worker = async () => {
      while (pendingDays.size && !stopped && now() >= cooldownUntil && now() >= archiveAnchorCooldownUntil) {
        const day = [...pendingDays].sort().at(-1);
        pendingDays.delete(day);
        if (cache.bonds[day] || isBelowArchiveFloor(day)) continue;
        activeBondDays.add(day);
        try {
          cache.bonds[day] = await fetchFinancialBondDay(daySeconds(day), {
            getJson: (path, options) => getJson(path, { ...options, lane: 'archive' }),
            head: health?.lastAggregated, readClosingBlock, readArchiveFloor
          });
          if (typeof readTotalBondAtHeight === 'function'
            && !cache.totalBonds[day]
            && !seedTotalBonds[day]
            && (!seedTotalBondLastDay || day > seedTotalBondLastDay)
            && Number.isSafeInteger(cache.bonds[day]?.height)
            && cache.bonds[day].height > 0) {
            const totalEntry = await readTotalBondAtHeight(cache.bonds[day].height, { day }).catch(() => null);
            if (totalEntry?.totalBondE8) cache.totalBonds[day] = totalEntry;
          }
          archiveFailures = 0;
          archiveFailureNewestDay = null;
          bondError = '';
          touchState();
          await save();
        } catch (error) {
          if (stopped) break;
          bondError = error.message;
          touchState();
          const abortedOrTimedOut = isAbortOrTimeoutError(error);
          failedDays.set(day, now() + (error.archiveUnavailable || abortedOrTimedOut || cooldownUntil > now() || archiveAnchorCooldownUntil > now() ? RETRY_MS : 60_000));
          if (error.archiveUnavailable) {
            archiveFailures++;
            if (!archiveFailureNewestDay || day > archiveFailureNewestDay) archiveFailureNewestDay = day;
            if (archiveFailures >= 3) {
              archiveFloor = archiveFailureNewestDay || day;
              cache.archiveFloor = archiveFloor;
              for (const pendingDay of [...pendingDays]) {
                if (isBelowArchiveFloor(pendingDay)) pendingDays.delete(pendingDay);
              }
              for (const failedDay of [...failedDays.keys()]) {
                if (isBelowArchiveFloor(failedDay)) failedDays.delete(failedDay);
              }
              await save();
            }
          } else {
            archiveFailures = 0;
            archiveFailureNewestDay = null;
          }
          // A shared breaker or anchor timeout should pause acquisition, not
          // drain thousands of dates through cooldown or repeated aborts.
          if (error.skipProvider || abortedOrTimedOut) break;
        } finally { activeBondDays.delete(day); }
      }
    };
    // Historical validators are large: three workers per configured partner,
    // still bounded by the transport's retention checks and per-provider pace.
    bondPromise = Promise.all(Array.from({ length: Math.max(1, Math.min(6, rpcConcurrency)) }, worker)).finally(() => {
      bondPromise = null;
      if (!pendingDays.size && !activeBondDays.size && !hasDeferredFailedBondDay()) {
        if (bondError) { bondError = ''; touchState(); }
      }
    });
  }

  function queueTotalBonds(points) {
    if (typeof readTotalBondAtHeight !== 'function' || stopped) return;
    for (const point of [...points].reverse()) {
      const day = point.day;
      if (cache.totalBonds[day] || cache.bonds[day]?.totalBondE8) continue;
      if (seedTotalBonds[day] || (seedTotalBondLastDay && day <= seedTotalBondLastDay)) continue;
      const height = Number(cache.bonds[day]?.height);
      if (!Number.isSafeInteger(height) || height <= 0 || isBelowArchiveFloor(day)) continue;
      if (activeTotalBondDays.has(day) || (failedTotalBondDays.get(day) || 0) > now()) continue;
      pendingTotalBondDays.add(day);
    }
    if (totalBondPromise || !pendingTotalBondDays.size || stopped) return;
    totalBondPromise = (async () => {
      while (pendingTotalBondDays.size && !stopped) {
        const day = [...pendingTotalBondDays].sort().at(-1);
        pendingTotalBondDays.delete(day);
        if (cache.totalBonds[day] || cache.bonds[day]?.totalBondE8) continue;
        const height = Number(cache.bonds[day]?.height);
        if (!Number.isSafeInteger(height) || height <= 0 || isBelowArchiveFloor(day)) continue;
        activeTotalBondDays.add(day);
        try {
          const entry = await readTotalBondAtHeight(height, { day });
          if (entry?.totalBondE8) {
            cache.totalBonds[day] = entry;
            touchState();
            await save();
          }
        } catch (error) {
          if (stopped) break;
          const retryDelay = error?.archiveUnavailable || isAbortOrTimeoutError(error) ? RETRY_MS : 5 * 60_000;
          failedTotalBondDays.set(day, now() + retryDelay);
        } finally {
          activeTotalBondDays.delete(day);
        }
      }
    })().finally(() => {
      totalBondPromise = null;
    });
  }

  function buildSnapshotCore(range) {
    const window = financialsWindow(range, now());
    const mergedTotalBonds = { ...seedTotalBonds, ...cache.totalBonds };
    const historyPoints = buildFinancialsPoints({
      ...window,
      swaps: Object.values(cache.swaps).map((entry) => entry.row),
      earnings: Object.values(cache.earnings).map((entry) => entry.row),
      bonds: cache.bonds,
      totalBonds: mergedTotalBonds,
      rewardAccounting
    });
    const currentLive = live?.from === window.to
      ? live
      : { from: window.to, through: window.to, mode: typeof readWsLive === 'function' ? 'ws-live' : 'midgard-5m' };
    const liveCarried = carryForwardSameDayBond(currentLive, window.to, now());
    const liveMode = currentLive.mode === 'ws-live' ? 'ws-live' : 'midgard-5m';
    const liveThroughHeight = liveMode === 'ws-live' && Number.isSafeInteger(currentLive.throughHeight) && currentLive.throughHeight > 0
      ? currentLive.throughHeight : null;
    const liveThroughTime = currentLive.throughTime
      || (currentLive.through > currentLive.from ? new Date(currentLive.through * 1000).toISOString() : null);
    const liveThrough = currentLive.through > currentLive.from
      ? (currentLive.throughTime || new Date(currentLive.through * 1000).toISOString())
      : null;
    const liveEvidence = liveMode === 'ws-live' && currentLive.rewardAccounting
      ? currentLive.rewardAccounting
      : rewardAccounting[utcDay(window.to)];
    const liveEmissionsAsOfHeight = currentLive.emissionsAsOfHeight
      ?? liveEvidence?.emissionsAsOfHeight
      ?? (liveEvidence?.emissionsComplete ? liveEvidence?.lastHeight : null)
      ?? null;
    const points = appendFinancialsLivePoint(historyPoints, buildLiveFinancialsPoint({
      ...currentLive,
      bond: liveCarried.bond,
      totalBond: liveCarried.bond?.totalBondE8 ?? null,
      bondAsOf: liveCarried.bondAsOf,
      throughHeight: liveThroughHeight,
      throughTime: liveThroughTime,
      rewardAccounting: liveEvidence
    }), range);
    return {
      window, currentLive, liveCarried, liveMode, liveThroughHeight, liveThroughTime,
      liveThrough, liveEmissionsAsOfHeight, points
    };
  }

  function resolveModelRevision(dayStart) {
    if (currentModelRevision && lastDigestEpoch === stateEpoch && lastDigestDay === dayStart) {
      return currentModelRevision;
    }
    const canonical = buildSnapshotCore('all');
    const digestInput = {
      throughDay: utcDay(canonical.window.to),
      points: canonical.points,
      live: {
        day: utcDay(canonical.currentLive.from),
        through: canonical.liveThrough,
        throughHeight: canonical.liveThroughHeight,
        throughTime: canonical.liveThroughTime,
        mode: canonical.liveMode,
        emissionsAsOfHeight: canonical.liveEmissionsAsOfHeight,
        bondAsOf: canonical.liveCarried.bondAsOf,
        error: liveError,
        bondError: liveBondError
      },
      historyError,
      bondError,
      accountingError,
      archiveFloor: archiveFloor || archiveFloorDayFromEarliestMs(liveArchiveFloorMs)
    };
    const digest = createHash('sha256').update(JSON.stringify(digestInput)).digest('hex').slice(0, 12);
    lastDigestEpoch = stateEpoch;
    lastDigestDay = dayStart;
    if (digest !== lastRevisionDigest) {
      revisionSeq += 1;
      lastRevisionDigest = digest;
      currentModelRevision = `fin:${revisionSeq}:${canonical.liveThroughHeight || 0}:${digest}`;
    }
    return currentModelRevision;
  }

  function snapshot(range = '30d') {
      const {
        window, currentLive, liveCarried, liveMode, liveThroughHeight, liveThroughTime,
        liveThrough, liveEmissionsAsOfHeight, points
      } = buildSnapshotCore(range);
      const modelRevision = resolveModelRevision(window.to);
      const aprDays = points.filter((point) => point.bondingApr !== null).length;
      const pending = points.filter((point) => pendingDays.has(point.day)).length;
      const midgardAsOfSec = Number(health?.lastAggregated?.timestamp) || 0;
      const asOfSec = Math.max(midgardAsOfSec, wsHeadSec);
      const wsFresh = wsHeadSec > 0 && now() - wsHeadSec * 1000 <= 15 * 60_000;
      const midgardInSync = health?.inSync !== false || wsFresh;
      const liveFreshRefMs = liveThroughTime ? Date.parse(liveThroughTime) : currentLive.through * 1000;
      return {
        range,
        model_revision: modelRevision,
        points,
        asOf: asOfSec > 0 ? new Date(asOfSec * 1000).toISOString() : null,
        throughDay: utcDay(window.to), historyStart: '2021-04-13',
        stale: Boolean(historyError) || !asOfSec || !midgardInSync || now() - asOfSec * 1000 > 15 * 60_000,
        error: historyError,
        live: {
          day: utcDay(currentLive.from),
          through: liveThrough,
          throughHeight: liveThroughHeight,
          throughTime: liveThroughTime,
          mode: liveMode,
          emissionsAsOfHeight: liveEmissionsAsOfHeight,
          bondAsOf: liveCarried.bondAsOf,
          refreshMs: liveMode === 'ws-live' ? WS_LIVE_REFRESH_MS : LIVE_REFRESH_MS,
          intervalSeconds: liveMode === 'ws-live' ? null : 300,
          stale: Boolean(liveError) || !midgardInSync || now() - liveFreshRefMs > 600_000,
          error: liveError, bondError: liveBondError, bondPending: Boolean(liveBondPromise)
        },
        bonding: {
          days: aprDays,
          pending: pending + points.filter((point) => activeBondDays.has(point.day)).length,
          error: bondError,
          archiveFloor: archiveFloor || archiveFloorDayFromEarliestMs(liveArchiveFloorMs)
        },
        rewardAccounting: { updatedAt: accountingUpdatedAt, error: accountingError,
          completeDays: points.filter(point => point.rewardAccounting.complete).length,
          observedDays: points.length },
        sources: { volume: liveMode === 'ws-live' ? 'thorchain-ws:block-ledger' : 'liquify-midgard:history/swaps',
          income: liveMode === 'ws-live' ? 'thorchain-ws:block-ledger' : 'liquify-midgard:history/earnings',
          bond: 'thorchain-rpc:types.Query/Nodes', revshare: 'thorchain-rpc:rev_share.payout',
          emissions: 'historical-reserve-formula-v1' }
      };
  }

  async function refreshHistory(range = '30d') {
    await ready;
    try { await fillHistory(financialsWindow(range, now())); historyError = ''; touchState(); }
    catch (error) { historyError = error.message; touchState(); }
    await syncArchiveFloor();
    const completedPoints = snapshot(range).points.filter((point) => !point.partial);
    queueBonds(completedPoints);
    queueTotalBonds(completedPoints);
  }

  async function refreshRewardAccounting() {
    if (!readRewardAccounting || stopped) return;
    if (accountingPromise) return accountingPromise;
    const window = financialsWindow('all', now());
    const through = live?.from === window.to && live.mode !== 'ws-live' && live.through > window.to
      ? live.through : window.to;
    accountingPromise = (async () => {
      try {
        const observed = await readRewardAccounting({ from: window.from, through });
        if (stopped) return;
        rewardAccounting = observed;
        accountingError = '';
        accountingUpdatedAt = new Date(now()).toISOString();
        touchState();
      } catch (error) {
        accountingError = error.message;
        touchState();
        // Last-good complete historical observations remain useful. Exact
        // cutoff validation prevents an old live total from masquerading as
        // the new interval while acquisition is unavailable.
      }
    })().finally(() => { accountingPromise = null; });
    return accountingPromise;
  }

  async function getCompletedEarnings() {
    await ready;
    const days = {};
    for (const entry of Object.values(cache.earnings)) {
      const row = entry?.row;
      const start = Number(row?.startTime), end = Number(row?.endTime);
      if (!Number.isSafeInteger(start) || end - start !== 86400) continue;
      days[utcDay(start)] = {
        liquidityFees: row.liquidityFees,
        blockRewards: row.blockRewards,
        runePriceUSD: row.runePriceUSD
      };
    }
    return {
      schema: 'financials-daily-earnings:v1',
      watermark: Number(health?.lastAggregated?.timestamp) || null,
      days
    };
  }

  return {
    refreshHistory,
    refreshRewardAccounting,
    getCompletedEarnings,
    getLiveMode: () => (live?.mode === 'ws-live' && !liveError ? 'ws-live' : 'midgard-5m'),
    liveBuckets: sharedLiveBuckets,
    async refreshLive(options = {}) { await ready; await refreshLive(financialsWindow('30d', now()).to, options); },
    async getSnapshot(range = '30d') { await ready; return snapshot(range); },
    async getHistory(range = '30d') {
      await Promise.all([refreshHistory(range), this.refreshLive()]);
      await refreshRewardAccounting();
      const result = snapshot(range);
      if (historyError && !result.points.some((point) => point.incomeRune !== null || point.volumeRune !== null)) throw new Error(historyError);
      return result;
    },
    async stop() { stopped = true; await Promise.allSettled([bondPromise, totalBondPromise, historyPromise, livePromise, liveBondPromise, accountingPromise]); await saveQueue; }
  };
}
