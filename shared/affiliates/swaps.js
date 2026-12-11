/**
 * Runtime-neutral Affiliate Bucket Swap Drilldown parser, ranker, and bounded
 * Midgard `/actions` scanner. Shared by both backend handlers and the local
 * Vite dev middleware so frontend builds never import `backend/` code.
 */

import { financialPeriodWindow } from '../financials/day-window.js';
import { normalizeAffiliateCode, splitAffiliateRoute } from './catalog.js';

export const AFFILIATE_SWAP_PERIODS = Object.freeze(['day', 'week', 'month']);
export const DEFAULT_TOP_SWAPS_LIMIT = 10;
export const DEFAULT_MAX_MIDGARD_PAGES = 45;
export const DEFAULT_MIDGARD_TIME_BUDGET_MS = 15_000;
const MIDGARD_PAGE_LIMIT = 50;
const INTEGER_RE = /^\d+$/;
const RUNE_ASSET = 'THOR.RUNE';

function actionTimestampSeconds(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  if (numeric > 1e15) return Math.floor(numeric / 1e9);
  if (numeric > 1e12) return Math.floor(numeric / 1e3);
  return Math.floor(numeric);
}

/** @param {any} value */
function readNowMs(value) {
  if (typeof value === 'function') return Number(value());
  if (value instanceof Date) return value.getTime();
  return Number(value || Date.now());
}

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function nonNegativeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function isIntegerString(value) {
  return INTEGER_RE.test(String(value ?? '').trim());
}

function round2(value) {
  return value == null || !Number.isFinite(value) ? null : Math.round(value * 100) / 100;
}

function round4(value) {
  return value == null || !Number.isFinite(value) ? null : Math.round(value * 10_000) / 10_000;
}

/**
 * Resolves exact UTC `[from, to)` epoch seconds for an affiliate chart bucket
 * (`day`, `week` Mon-Sun, or `month`).
 */
export function resolveAffiliateSwapWindow(period, start, now = Date.now()) {
  const normalized = String(period || 'day').trim().toLowerCase();
  if (!AFFILIATE_SWAP_PERIODS.includes(normalized)) {
    throw new Error('period must be day, week, or month');
  }
  let normalizedStart = String(start || '').trim();
  if (normalized === 'month' && /^\d{4}-\d{2}-\d{2}$/.test(normalizedStart)) {
    normalizedStart = normalizedStart.slice(0, 7);
  }
  const win = financialPeriodWindow(normalized, normalizedStart, now, 'UTC');
  const nowSec = Math.floor(now / 1000);
  return {
    period: win.period,
    start: win.start,
    endDay: win.endDay,
    from: win.from,
    to: win.to,
    windowFrom: new Date(win.from * 1000).toISOString(),
    windowTo: new Date(win.to * 1000).toISOString(),
    utcDays: win.utcDays,
    partial: nowSec < win.to
  };
}

/**
 * Parses one Midgard `/v2/actions` swap action into a normalized drilldown row.
 * TC liquidity fees are valued in USD using exact swap RUNE price (when RUNE is
 * an input/output leg) or the UTC day's historical RUNE/USD price so rankings
 * match the affiliate history chart bars.
 */
export function parseMidgardAffiliateSwapAction(action, {
  runePriceByDay = new Map(),
  fallbackRunePriceUsd = null,
  targetCodes = null
} = {}) {
  if (!action || action.type !== 'swap' || action.status !== 'success') return null;

  const seconds = actionTimestampSeconds(action.date);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;

  const inLegs = Array.isArray(action.in) ? action.in : [];
  const txId = String(inLegs.find((leg) => leg?.txID)?.txID || '').trim().toUpperCase();
  if (!txId) return null;

  const swapMeta = action.metadata?.swap || {};
  const affiliateRoute = splitAffiliateRoute(swapMeta.affiliateAddress || '').join('/');
  if (targetCodes instanceof Set && targetCodes.size > 0) {
    const routeCodes = splitAffiliateRoute(affiliateRoute);
    if (!routeCodes.some((c) => targetCodes.has(c))) return null;
  }

  const inputCoins = inLegs.flatMap((leg) => (Array.isArray(leg?.coins) ? leg.coins : []));
  const inputAsset = String(inputCoins[0]?.asset || '').trim().toUpperCase();
  if (!inputAsset || !inputCoins.length) return null;

  let inputAmountE8 = 0n;
  for (const coin of inputCoins) {
    if (String(coin?.asset || '').trim().toUpperCase() !== inputAsset || !isIntegerString(coin?.amount)) {
      return null;
    }
    inputAmountE8 += BigInt(String(coin.amount).trim());
  }
  const inputAmount = Number(inputAmountE8) / 1e8;
  const inPriceUsd = positiveNumber(swapMeta.inPriceUSD);
  const volumeUsd = inPriceUsd !== null && Number.isFinite(inputAmount * inPriceUsd)
    ? inputAmount * inPriceUsd
    : null;

  const outLegs = Array.isArray(action.out) ? action.out : [];
  const nonAffOuts = outLegs.filter((leg) => !leg?.affiliate).flatMap((leg) => (Array.isArray(leg?.coins) ? leg.coins : []));
  const outputAsset = String(
    nonAffOuts[0]?.asset
    || swapMeta.streamingSwapMeta?.outCoin?.asset
    || ''
  ).trim().toUpperCase();

  const timestampIso = new Date(seconds * 1000).toISOString();
  const day = timestampIso.slice(0, 10);
  const outPriceUsd = positiveNumber(swapMeta.outPriceUSD);
  const runePriceUsd = (inputAsset === RUNE_ASSET && inPriceUsd !== null)
    ? inPriceUsd
    : (outputAsset === RUNE_ASSET && outPriceUsd !== null)
      ? outPriceUsd
      : (positiveNumber(runePriceByDay instanceof Map ? runePriceByDay.get(day) : null)
        ?? positiveNumber(fallbackRunePriceUsd));

  const tcFeeRune = isIntegerString(swapMeta.liquidityFee)
    ? Number(BigInt(String(swapMeta.liquidityFee).trim())) / 1e8
    : null;
  if (tcFeeRune === null) return null;

  const tcFeeUsd = runePriceUsd !== null ? tcFeeRune * runePriceUsd : null;
  const tcFeeBps = (tcFeeUsd !== null && volumeUsd !== null && volumeUsd > 0)
    ? (tcFeeUsd / volumeUsd) * 10_000
    : null;

  // Affiliate payout: prefer explicit affiliate output legs (in THOR.RUNE or output asset),
  // falling back to memo affiliateFee bps * volumeUsd when Midgard omits the affiliate out leg.
  const affOuts = outLegs
    .filter((leg) => leg?.affiliate)
    .flatMap((leg) => (Array.isArray(leg?.coins) ? leg.coins : []));
  let affFeeRune = 0;
  let affFeeUsd = 0;
  let hasExplicitAffOut = false;
  for (const coin of affOuts) {
    if (!isIntegerString(coin?.amount)) continue;
    const amt = Number(BigInt(String(coin.amount).trim())) / 1e8;
    const asset = String(coin?.asset || '').trim().toUpperCase();
    if (amt <= 0) continue;
    hasExplicitAffOut = true;
    if (asset === RUNE_ASSET) {
      affFeeRune += amt;
      if (runePriceUsd !== null) affFeeUsd += amt * runePriceUsd;
    } else if (asset === inputAsset && inPriceUsd !== null) {
      const usd = amt * inPriceUsd;
      affFeeUsd += usd;
      if (runePriceUsd !== null) affFeeRune += usd / runePriceUsd;
    } else if (asset === outputAsset && outPriceUsd !== null) {
      const usd = amt * outPriceUsd;
      affFeeUsd += usd;
      if (runePriceUsd !== null) affFeeRune += usd / runePriceUsd;
    }
  }

  const memoAffBps = nonNegativeNumber(swapMeta.affiliateFee);
  if (!hasExplicitAffOut) {
    if (memoAffBps !== null && memoAffBps > 0 && volumeUsd !== null) {
      affFeeUsd = (volumeUsd * memoAffBps) / 10_000;
      affFeeRune = runePriceUsd !== null ? affFeeUsd / runePriceUsd : 0;
    } else {
      affFeeUsd = 0;
      affFeeRune = 0;
    }
  }

  const effectiveAffBps = (volumeUsd !== null && volumeUsd > 0 && affFeeUsd > 0)
    ? (affFeeUsd / volumeUsd) * 10_000
    : (memoAffBps ?? 0);

  return {
    tx_id: txId,
    timestamp: timestampIso,
    day,
    input_asset: inputAsset,
    output_asset: outputAsset,
    volume_usd: round2(volumeUsd),
    tc_fee_usd: round2(tcFeeUsd),
    tc_fee_rune: round4(tcFeeRune),
    tc_fee_bps: round2(tcFeeBps),
    affiliate_fee_usd: round2(affFeeUsd),
    affiliate_fee_rune: round4(affFeeRune),
    affiliate_fee_bps: round2(effectiveAffBps),
    affiliate_route: affiliateRoute,
    streaming: Boolean(swapMeta.isStreamingSwap),
    source: 'midgard-actions'
  };
}

/**
 * Deduplicates swaps by `tx_id` and returns the top `limit` ranked by TC fee USD
 * (falling back to TC fee RUNE, then volume USD, then tx_id for stability).
 */
export function rankTopAffiliateSwaps(rows = [], limit = DEFAULT_TOP_SWAPS_LIMIT) {
  const byTx = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.tx_id) continue;
    const key = String(row.tx_id).toUpperCase();
    const prev = byTx.get(key);
    if (!prev) {
      byTx.set(key, { ...row, tx_id: key });
      continue;
    }
    // Prefer rows with higher TC fee or richer asset metadata when combining WS + Midgard.
    const prevScore = Number(prev.tc_fee_usd ?? prev.tc_fee_rune ?? 0);
    const nextScore = Number(row.tc_fee_usd ?? row.tc_fee_rune ?? 0);
    const merged = nextScore >= prevScore ? { ...prev, ...row, tx_id: key } : { ...row, ...prev, tx_id: key };
    if (!merged.input_asset) merged.input_asset = prev.input_asset || row.input_asset || '';
    if (!merged.output_asset) merged.output_asset = prev.output_asset || row.output_asset || '';
    byTx.set(key, merged);
  }

  return [...byTx.values()]
    .sort((a, b) => {
      const feeDiff = (Number(b.tc_fee_usd ?? -1) - Number(a.tc_fee_usd ?? -1));
      if (feeDiff !== 0) return feeDiff;
      const runeDiff = (Number(b.tc_fee_rune ?? -1) - Number(a.tc_fee_rune ?? -1));
      if (runeDiff !== 0) return runeDiff;
      const volDiff = (Number(b.volume_usd ?? -1) - Number(a.volume_usd ?? -1));
      if (volDiff !== 0) return volDiff;
      return String(a.tx_id).localeCompare(String(b.tx_id));
    })
    .slice(0, Math.max(1, Math.trunc(Number(limit) || DEFAULT_TOP_SWAPS_LIMIT)));
}

/**
 * Bounded Midgard `/v2/actions?type=swap&affiliate=...` scanner for a UTC window.
 * Walks backward via `nextPageToken` until the window is exhausted or the page /
 * time budget is reached, returning the top `limit` swaps by TC liquidity fee.
 */
export async function fetchMidgardAffiliateSwapsInWindow({
  fetchMidgard,
  codes = [],
  fromSec,
  toSec,
  runePriceByDay = new Map(),
  fallbackRunePriceUsd = null,
  limit = DEFAULT_TOP_SWAPS_LIMIT,
  maxPages = DEFAULT_MAX_MIDGARD_PAGES,
  timeBudgetMs = DEFAULT_MIDGARD_TIME_BUDGET_MS,
  now = Date.now
}) {
  const normalizedCodes = [...new Set(
    (Array.isArray(codes) ? codes : [codes]).map(normalizeAffiliateCode).filter(Boolean)
  )];
  if (!normalizedCodes.length || !(toSec > fromSec)) {
    return {
      swaps: [],
      scannedSwaps: 0,
      pages: 0,
      complete: true,
      partialScan: false,
      earliestScannedAt: null
    };
  }

  const targetCodes = new Set(normalizedCodes);
  const affiliateParam = encodeURIComponent(normalizedCodes.join(','));
  const startedMs = readNowMs(now);
  const seenTokens = new Set();
  const seenTxIds = new Set();
  let top = [];
  let pages = 0;
  let scannedSwaps = 0;
  let complete = false;
  let nextPageToken = '';
  let earliestSec = Infinity;

  while (pages < maxPages) {
    if (pages > 0 && (readNowMs(now) - startedMs) >= timeBudgetMs) {
      break;
    }
    const qs = nextPageToken
      ? `type=swap&affiliate=${affiliateParam}&fromTimestamp=${fromSec}&timestamp=${toSec}&limit=${MIDGARD_PAGE_LIMIT}&nextPageToken=${encodeURIComponent(nextPageToken)}`
      : `type=swap&affiliate=${affiliateParam}&fromTimestamp=${fromSec}&timestamp=${toSec}&limit=${MIDGARD_PAGE_LIMIT}`;
    const payload = await fetchMidgard(`/actions?${qs}`);
    pages += 1;

    const actions = Array.isArray(payload?.actions) ? payload.actions : [];
    if (!actions.length) {
      complete = true;
      break;
    }

    let reachedBeforeWindow = false;
    for (const action of actions) {
      const sec = actionTimestampSeconds(action?.date);
      if (Number.isFinite(sec) && sec > 0) {
        if (sec < earliestSec) earliestSec = sec;
        if (sec < fromSec) {
          reachedBeforeWindow = true;
          continue;
        }
        if (sec >= toSec) continue;
      }
      const parsed = parseMidgardAffiliateSwapAction(action, {
        runePriceByDay,
        fallbackRunePriceUsd,
        targetCodes
      });
      if (!parsed) continue;
      if (!seenTxIds.has(parsed.tx_id)) {
        seenTxIds.add(parsed.tx_id);
        scannedSwaps += 1;
      }
      top.push(parsed);
    }

    // Keep memory O(limit) even across 45 pages.
    if (top.length > limit * 2) {
      top = rankTopAffiliateSwaps(top, limit);
    }

    const token = String(payload?.meta?.nextPageToken || '').trim();
    if (reachedBeforeWindow || actions.length < MIDGARD_PAGE_LIMIT || !token || seenTokens.has(token)) {
      complete = true;
      break;
    }
    seenTokens.add(token);
    nextPageToken = token;
  }

  return {
    swaps: rankTopAffiliateSwaps(top, limit),
    scannedSwaps,
    pages,
    complete,
    partialScan: !complete,
    earliestScannedAt: Number.isFinite(earliestSec) ? new Date(earliestSec * 1000).toISOString() : null
  };
}
