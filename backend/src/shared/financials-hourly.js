import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { financialHourlyPoint, financialHourlyWindow, sliceFinancialHourlyPayload } from '../../../shared/financials/hourly.js';
import { integerAmount } from '../../../shared/financials/model.js';
import { fetchFinancialLiveTotals } from './financials-history.js';

export const WS_HOURLY_REFRESH_MS = 10_000;
export const MIDGARD_HOURLY_REFRESH_MS = 60_000;

// Separate bounded cache: hourly acquisition never starts validator queries or
// touches the daily roster. Production supplies the shared provider dispatcher.
export function createFinancialsHourlyService({ cacheDir, requestJson, liveBuckets, readWsHourly, now = Date.now } = {}) {
  let cache = { version: 1, swaps: {}, earnings: {} }, live = null, health = null;
  let active, stopped = false, nextRefresh = 0, nextMidgardRefresh = 0, error = '';
  let wsLiveProven = false, wsThroughHeight = null, wsThroughTime = null;
  let revisionSeq = 0, lastRevisionDigest = '', currentModelRevision = '';
  const controller = new AbortController();
  const file = cacheDir && path.join(cacheDir, 'hourly-v1.json');
  const ready = (async () => {
    if (!file) return;
    try {
      const stored = JSON.parse(await readFile(file, 'utf8'));
      if (stored.version === 1 && stored.swaps && stored.earnings) cache = stored;
    } catch { /* A cold hourly cache fills newest-first, in bounded chunks. */ }
  })();
  const getJson = route => requestJson(route, { service: 'midgard', lane: 'hourly', signal: controller.signal });
  async function save() {
    if (!file) return;
    await mkdir(cacheDir, { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(cache));
    await rename(`${file}.tmp`, file);
  }
  async function fill(kind, from, to, indexed) {
    if (to <= from) return;
    const query = new URLSearchParams({ interval: 'hour', from: String(from), count: String((to - from) / 3600) });
    const result = await getJson(`/history/${kind}?${query}`);
    if (!Array.isArray(result?.intervals)) throw new Error(`Invalid hourly ${kind} response`);
    const rows = new Map(result.intervals.map(row => [Number(row.startTime), row]));
    const fields = kind === 'swaps' ? ['totalVolume', 'totalVolumeUSD'] : ['earnings', 'liquidityFees'];
    const accepted = [];
    for (let start = from; start < to; start += 3600) {
      const row = rows.get(start);
      if (!row || Number(row.endTime) !== start + 3600 || start + 3600 > indexed
        || fields.some(field => integerAmount(row[field]) === null)) throw new Error(`Incomplete hourly ${kind} coverage`);
      const { pools, ...compact } = row;
      accepted.push([start, { row: compact, fetchedAt: now() }]);
    }
    for (const [start, entry] of accepted) cache[kind][start] = entry;
    await save();
  }
  async function acquire(startedAt = now()) {
    await ready;
    const window = financialHourlyWindow('30d', now());
    const current = window.to - 3600;
    if (live?.from !== current) live = null;
    let wsCoveredLive = false;
    if (typeof readWsHourly === 'function') {
      const recentMissing = [];
      for (let start = current - 23 * 3600; start < current; start += 3600) {
        if (!cache.swaps[start] || !cache.earnings[start]) recentMissing.push(start);
      }
      const ws = await readWsHourly({ current, missingHours: recentMissing, now: now() }).catch(() => null);
      if (ws && Number(ws.headSec) > 0) {
        let updated = false;
        for (const [startKey, pair] of Object.entries(ws.hours || {})) {
          const start = Number(startKey);
          if (!Number.isSafeInteger(start) || !pair?.swaps || !pair?.earnings) continue;
          cache.swaps[start] = { row: pair.swaps, fetchedAt: now(), source: 'ws-block-ledger' };
          cache.earnings[start] = { row: pair.earnings, fetchedAt: now(), source: 'ws-block-ledger' };
          updated = true;
        }
        live = ws.live ? { ...ws.live, mode: 'ws-live' } : null;
        wsCoveredLive = true;
        wsLiveProven = true;
        wsThroughHeight = Number.isSafeInteger(ws.throughHeight) && ws.throughHeight > 0 ? ws.throughHeight : null;
        wsThroughTime = ws.throughTime || null;
        for (const kind of ['swaps', 'earnings']) {
          for (const start of Object.keys(cache[kind])) if (Number(start) < window.from) delete cache[kind][start];
        }
        if (updated) await save();
        let anyMissing = false;
        for (const kind of ['swaps', 'earnings']) {
          for (let start = window.from; start < current; start += 3600) {
            if (!cache[kind][start]) { anyMissing = true; break; }
          }
          if (anyMissing) break;
        }
        if (!anyMissing) {
          health = { inSync: true, lastAggregated: { timestamp: Number(ws.headSec) } };
          nextRefresh = startedAt + WS_HOURLY_REFRESH_MS;
          return;
        }
        // M3: Keep historical Midgard backfill strictly on its 60s cadence while
        // allowing proven local WS live-hour refreshes at WS_HOURLY_REFRESH_MS.
        if (now() < nextMidgardRefresh) {
          health = { inSync: true, lastAggregated: { timestamp: Number(ws.headSec) } };
          nextRefresh = startedAt + WS_HOURLY_REFRESH_MS;
          return;
        }
      } else {
        wsLiveProven = false;
        wsThroughHeight = null;
        wsThroughTime = null;
        // M3: Never accelerate Midgard fallback acquisition when WS coverage fails.
        if (now() < nextMidgardRefresh) {
          nextRefresh = Math.min(nextMidgardRefresh, startedAt + WS_HOURLY_REFRESH_MS);
          return;
        }
      }
    } else {
      wsLiveProven = false;
    }
    nextMidgardRefresh = now() + MIDGARD_HOURLY_REFRESH_MS;
    nextRefresh = typeof readWsHourly === 'function' ? startedAt + WS_HOURLY_REFRESH_MS : nextMidgardRefresh;
    health = await getJson('/health');
    const indexed = Number(health?.lastAggregated?.timestamp);
    if (!(indexed > 0)) throw new Error('Hourly source watermark is unavailable');
    const closedTo = Math.min(current, Math.floor(indexed / 3600) * 3600);
    // First deliver the latest 24 buckets. At each hour rollover when H-1 is
    // newly closed, fold H-2 into the same count=2 fetch for a settled re-check
    // at zero extra Midgard calls instead of re-fetching completed hours every 5m.
    for (const kind of ['swaps', 'earnings']) {
      const recentFrom = current - 23 * 3600;
      const missing = [];
      for (let start = recentFrom; start < closedTo; start += 3600) {
        if (!cache[kind][start]) missing.push(start);
      }
      if (missing.length && missing[0] === current - 3600 && current - 7200 >= recentFrom) {
        const prior = cache[kind][current - 7200];
        if (!prior || prior.fetchedAt < current * 1000) missing.unshift(current - 7200);
      }
      if (missing.length) await fill(kind, missing[0], missing.at(-1) + 3600, indexed);
    }
    if (!wsCoveredLive) {
      const through = Math.min(window.to, Math.floor(Math.min(indexed, now() / 1000) / 300) * 300);
      if (live?.from !== current) live = null;
      if (through > current && through > (live?.through || 0)) {
        const totals = liveBuckets
          ? await liveBuckets.acquire(current, through, {
            getJson, retainFrom: Math.floor(current / 86400) * 86400
          })
          : await fetchFinancialLiveTotals(current, through, { getJson });
        live = { from: current, through, mode: 'midgard-5m', ...totals };
      }
    }
    for (const kind of ['swaps', 'earnings']) {
      let lastMissing;
      for (let start = current - 24 * 3600; start >= window.from; start -= 3600) {
        if (!cache[kind][start]) { lastMissing = start; break; }
      }
      if (lastMissing !== undefined) {
        let first = lastMissing;
        while (first > window.from && lastMissing - first < 119 * 3600 && !cache[kind][first - 3600]) first -= 3600;
        await fill(kind, first, lastMissing + 3600, indexed);
      }
      for (const start of Object.keys(cache[kind])) if (Number(start) < window.from) delete cache[kind][start];
    }
    await save();
  }
  function resolveHourlyRevision(points, liveMeta) {
    const digest = createHash('sha256').update(JSON.stringify({ points, liveMeta, error })).digest('hex').slice(0, 12);
    if (digest !== lastRevisionDigest) {
      revisionSeq += 1;
      lastRevisionDigest = digest;
      currentModelRevision = `finh:${revisionSeq}:${liveMeta.throughHeight || 0}:${digest}`;
    }
    return currentModelRevision;
  }
  return {
    getLiveMode: () => (wsLiveProven && !error ? 'ws-live' : 'midgard-5m'),
    async refresh() {
      if (stopped) return;
      if (active) return active;
      const startedAt = now();
      if (startedAt < nextRefresh) return;
      nextRefresh = startedAt + (typeof readWsHourly === 'function' ? WS_HOURLY_REFRESH_MS : MIDGARD_HOURLY_REFRESH_MS);
      active = acquire(startedAt).then(() => { error = ''; }).catch(failure => {
        if (stopped) return;
        error = failure.message;
        const retryAt = Date.parse(failure.retryAt || failure.blockedUntil) || 0;
        nextMidgardRefresh = Math.max(nextMidgardRefresh, retryAt);
        if (!wsLiveProven) nextRefresh = Math.max(nextRefresh, retryAt);
      }).finally(() => { active = null; });
      return active;
    },
    async getSnapshot(range = '24h') {
      await ready;
      const { from, to } = financialHourlyWindow('30d', now()), points = [];
      for (let start = from; start < to; start += 3600) {
        points.push(start === to - 3600
          ? financialHourlyPoint(start, live?.from === start ? live.swaps : null, live?.from === start ? live.earnings : null,
            live?.from === start ? live.through : start)
          : financialHourlyPoint(start, cache.swaps[start]?.row, cache.earnings[start]?.row));
      }
      const latest = points.findLast(point => point.volumeRune !== null && point.incomeRune !== null);
      const mode = (live?.mode === 'ws-live' || wsLiveProven) ? 'ws-live' : 'midgard-5m';
      const throughHeight = mode === 'ws-live'
        ? (live?.from === to - 3600 ? (live.throughHeight ?? wsThroughHeight) : wsThroughHeight)
        : null;
      const through = (live?.from === to - 3600 && live?.throughTime)
        ? live.throughTime
        : (latest ? new Date(latest.through * 1000).toISOString() : null);
      const throughTime = (live?.from === to - 3600 && live?.throughTime)
        ? live.throughTime
        : (mode === 'ws-live' && wsThroughTime ? wsThroughTime : through);
      const liveMeta = {
        through,
        throughHeight,
        throughTime,
        mode,
        refreshMs: mode === 'ws-live' ? WS_HOURLY_REFRESH_MS : MIDGARD_HOURLY_REFRESH_MS,
        intervalSeconds: mode === 'ws-live' ? null : 300
      };
      const modelRevision = resolveHourlyRevision(points, liveMeta);
      return sliceFinancialHourlyPayload({ points, error, stale: Boolean(error) || health?.inSync === false,
        model_revision: modelRevision,
        asOf: health?.lastAggregated?.timestamp ? new Date(health.lastAggregated.timestamp * 1000).toISOString() : null,
        live: liveMeta
      }, range, now());
    },
    async stop() { stopped = true; controller.abort(); await active; }
  };
}
