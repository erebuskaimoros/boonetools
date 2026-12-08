export const FINANCIAL_DAY_SSE_DEBOUNCE_MS = 15_000;

/** Open partial days can react to committed `financials:all:v1` revisions on
 * SSE while the server coalesces refreshes per (day, timezone, asset, revision). */
export function shouldRefreshFinancialDayOnModelReady(detail) {
  return Boolean(
    detail
    && detail.partial === true
    && !detail.deferred
    && detail.availability !== 'before-tracking'
  );
}

/** Remaining debounce wait before issuing an SSE-triggered DayDetail refresh. */
export function financialDayLiveRefreshDelay(lastLoadedAt, now = Date.now(), debounceMs = FINANCIAL_DAY_SSE_DEBOUNCE_MS) {
  if (!Number.isFinite(lastLoadedAt)) return 0;
  return Math.max(0, debounceMs - Math.max(0, now - lastLoadedAt));
}

/** Polls only our database-backed endpoint. Keep an actively viewed queue
 * lease alive without spinning on a provider/budget deferral. Hidden panels
 * do not call this endpoint; only untracked historical scans pause when their
 * lease expires. Collector-owned daily rosters continue in the background. */
export function financialDayPollDelay(detail, error, now = Date.now()) {
  if (detail?.availability === 'before-tracking') return null;
  if (detail?.swapAvailability === 'before-tracking' && !detail?.partial) return null;
  if (detail?.swapRankingBasis === 'pool-liquidity-fees-usd' && detail?.refreshing) return 60_000;
  if (detail?.deferred) {
    const retryAt = Date.parse(detail.retryAt || '');
    return Number.isFinite(retryAt) ? Math.max(5000, Math.min(60_000, retryAt - now)) : 60_000;
  }
  if (error || detail?.error) return 30_000;
  if (detail?.loading || detail?.refreshing) return 5000;
  if (detail?.settlement?.status === 'pending') return 60_000;
  if (detail?.partial) return 60_000;
  const ranking = detail?.poolRanking;
  if (ranking) {
    const through = Date.parse(ranking.through || '');
    const windowTo = Date.parse(detail.windowTo || '');
    if (ranking.complete !== true || ranking.stale || !Number.isFinite(through)
      || (Number.isFinite(windowTo) && through < Math.min(windowTo, now))) return 60_000;
  }
  return null;
}
