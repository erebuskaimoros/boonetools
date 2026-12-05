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
const LIVE_REFRESH_MS = 30_000;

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
  readClosingBlock, readLiveBond, readArchiveFloor, readWsLive, liveBuckets,
  now = Date.now, requestSpacingMs = 650, rpcConcurrency = 3 } = {}) {
  const sharedLiveBuckets = liveBuckets || createFinancialLiveBucketStore();
  const publicRequest = createProviderServices({ defaults: { fetchImpl, timeoutMs: 60_000,
    headers: { Accept: 'application/json', 'x-client-id': 'BooneTools-Financials' } } });
  const request = requestJson || ((path, { service = 'midgard' } = {}) => publicRequest(service, path));
  let cache = { version: CACHE_VERSION, swaps: {}, earnings: {}, bonds: {} };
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
  let livePromise = null;
  let liveBondPromise = null;
  let live = null;
  let liveExpires = 0;
  let liveError = '';
  let liveBondError = '';
  let rewardAccounting = {};
  let accountingPromise = null;
  let accountingError = '';
  let accountingUpdatedAt = null;
  const activeBondDays = new Set();
  let stopped = false;
  let archiveFloor = null;
  let liveArchiveFloorMs = null;
  let archiveFailures = 0;
  let archiveFailureNewestDay = null;
  let bondError = '';
  const pendingDays = new Set();
  const failedDays = new Map();
  const cacheFile = cacheDir && path.join(cacheDir, 'history-v1.json');
  const ready = (async () => {
    if (!cacheFile) return;
    try {
      const stored = JSON.parse(await readFile(cacheFile, 'utf8'));
      if (stored.version === CACHE_VERSION && stored.swaps && stored.earnings && stored.bonds) {
        cache = stored;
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
    if (liveBondPromise || snapshot.bond || snapshot.through <= snapshot.from || stopped) return;
    liveBondPromise = (async () => {
      if (typeof readLiveBond === 'function') {
        const coreBond = await readLiveBond({ from: snapshot.from, to: snapshot.through }).catch(() => null);
        if (coreBond?.activeBondE8) return coreBond;
      }
      return fetchFinancialBondDay(snapshot.from, {
        getJson: (path, options) => getJson(path, { ...options, lane: 'live' }),
        head: health?.lastAggregated, to: snapshot.through, readClosingBlock
      });
    })().then((bond) => {
      if (live === snapshot) { snapshot.bond = bond; liveBondError = ''; }
    }).catch((error) => {
      if (live === snapshot) liveBondError = error.message;
    }).finally(() => { liveBondPromise = null; });
  }

  async function refreshLive(dayStart) {
    // In-progress data is memory-only. It must never become a cached closing
    // day, especially across UTC midnight or a dev-server restart.
    if (live?.from !== dayStart) {
      live = { from: dayStart, through: dayStart };
      sharedLiveBuckets.pruneBefore(dayStart);
      liveExpires = 0;
      liveError = '';
      liveBondError = '';
    }
    if (livePromise) { await livePromise; return refreshLive(dayStart); }
    if (now() < liveExpires) return;
    liveExpires = now() + LIVE_REFRESH_MS;
    const work = async () => {
      try {
        if (typeof readWsLive === 'function') {
          const ws = await readWsLive({ dayStart, now: now() }).catch(() => null);
          if (ws && ws.from === dayStart && ws.through >= dayStart) {
            if (Number(ws.headSec) > 0) wsHeadSec = Math.max(wsHeadSec, Number(ws.headSec));
            if (ws.through > dayStart && ws.swaps && ws.earnings && (ws.through > live.through || !live.swaps)) {
              live = { from: dayStart, through: ws.through, swaps: ws.swaps, earnings: ws.earnings, source: 'ws-block-ledger' };
              liveBondError = '';
            }
            liveError = '';
            queueLiveBond(live);
            return;
          }
        }
        const latest = await getJson('/health', { lane: 'live' });
        const indexed = Number(latest?.lastAggregated?.timestamp);
        if (!Number.isFinite(indexed) || indexed < dayStart) throw new Error('Today is not indexed yet');
        health = latest;
        healthExpires = now() + REFRESH_MS;
        const through = Math.min(dayStart + 86400, Math.floor(Math.min(indexed, now() / 1000) / 300) * 300);
        if (through > dayStart && through > live.through) {
          const totals = await sharedLiveBuckets.acquire(dayStart, through, {
            getJson: (path, options) => getJson(path, { ...options, lane: 'live' }),
            retainFrom: dayStart
          });
          live = { from: dayStart, through, ...totals };
          liveBondError = '';
        }
        liveError = '';
        queueLiveBond(live);
      } catch (error) { liveError = error.message; }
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
      bondError = '';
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
          archiveFailures = 0;
          archiveFailureNewestDay = null;
          bondError = '';
          await save();
        } catch (error) {
          if (stopped) break;
          bondError = error.message;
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
        bondError = '';
      }
    });
  }

  function snapshot(range = '30d') {
      const window = financialsWindow(range, now());
      const historyPoints = buildFinancialsPoints({
        ...window,
        swaps: Object.values(cache.swaps).map((entry) => entry.row),
        earnings: Object.values(cache.earnings).map((entry) => entry.row), bonds: cache.bonds, rewardAccounting
      });
      const currentLive = live?.from === window.to ? live : { from: window.to, through: window.to };
      const points = appendFinancialsLivePoint(historyPoints, buildLiveFinancialsPoint({ ...currentLive,
        rewardAccounting: rewardAccounting[utcDay(window.to)] }), range);
      const aprDays = points.filter((point) => point.bondingApr !== null).length;
      const pending = points.filter((point) => pendingDays.has(point.day)).length;
      const midgardAsOfSec = Number(health?.lastAggregated?.timestamp) || 0;
      const asOfSec = Math.max(midgardAsOfSec, wsHeadSec);
      const wsFresh = wsHeadSec > 0 && now() - wsHeadSec * 1000 <= 15 * 60_000;
      const midgardInSync = health?.inSync !== false || wsFresh;
      return {
        range, points,
        asOf: asOfSec > 0 ? new Date(asOfSec * 1000).toISOString() : null,
        throughDay: utcDay(window.to), historyStart: '2021-04-13',
        stale: Boolean(historyError) || !asOfSec || !midgardInSync || now() - asOfSec * 1000 > 15 * 60_000,
        error: historyError,
        live: {
          day: utcDay(currentLive.from), through: currentLive.through > currentLive.from ? new Date(currentLive.through * 1000).toISOString() : null,
          refreshMs: LIVE_REFRESH_MS, intervalSeconds: 300,
          stale: Boolean(liveError) || !midgardInSync || now() / 1000 - currentLive.through > 600,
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
        sources: { volume: 'liquify-midgard:history/swaps', income: 'liquify-midgard:history/earnings',
          bond: 'thorchain-rpc:types.Query/Nodes', revshare: 'thorchain-rpc:rev_share.payout',
          emissions: 'historical-reserve-formula-v1' }
      };
  }

  async function refreshHistory(range = '30d') {
    await ready;
    try { await fillHistory(financialsWindow(range, now())); historyError = ''; }
    catch (error) { historyError = error.message; }
    await syncArchiveFloor();
    queueBonds(snapshot(range).points.filter((point) => !point.partial));
  }

  async function refreshRewardAccounting() {
    if (!readRewardAccounting || stopped) return;
    if (accountingPromise) return accountingPromise;
    const window = financialsWindow('all', now());
    const through = live?.from === window.to && live.through > window.to ? live.through : window.to;
    accountingPromise = (async () => {
      try {
        const observed = await readRewardAccounting({ from: window.from, through });
        if (stopped) return;
        rewardAccounting = observed;
        accountingError = '';
        accountingUpdatedAt = new Date(now()).toISOString();
      } catch (error) {
        accountingError = error.message;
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
    liveBuckets: sharedLiveBuckets,
    async refreshLive() { await ready; await refreshLive(financialsWindow('30d', now()).to); },
    async getSnapshot(range = '30d') { await ready; return snapshot(range); },
    async getHistory(range = '30d') {
      await Promise.all([refreshHistory(range), this.refreshLive()]);
      await refreshRewardAccounting();
      const result = snapshot(range);
      if (historyError && !result.points.some((point) => point.incomeRune !== null || point.volumeRune !== null)) throw new Error(historyError);
      return result;
    },
    async stop() { stopped = true; await Promise.allSettled([bondPromise, historyPromise, livePromise, liveBondPromise, accountingPromise]); await saveQueue; }
  };
}
