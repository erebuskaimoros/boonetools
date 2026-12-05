import { createHash } from 'node:crypto';
import { fetchMidgard } from './midgard.js';
import { POOL_ANALYSIS_TABLE_PERIODS, parsePoolAnalysisSwapInterval, nonNegativeBaseString } from './pool-analysis.js';

const DAY = 86400;
const WS_SWAP_SOURCE = 'thorchain-block-swaps';
const MIDGARD_SWAP_SOURCE = 'liquify-midgard-swaps';
export const POOL_ANALYSIS_SNAPSHOT_SECONDS = 900;
export const POOL_ANALYSIS_VALUATION_BASIS = Object.freeze({
  WS_BLOCK_SWAPS: 'ws-block-swaps',
  MIDGARD_PREFIX_DIFF: 'midgard-prefix-diff',
  MIDGARD_COMPLETED_DAYS: 'midgard-completed-days',
  MIXED: 'mixed',
  COMPLETED_DAYS: 'completed-days'
});
const day = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);
const iso = (seconds) => new Date(seconds * 1000).toISOString();
const midnight = (seconds) => Math.floor(seconds / DAY) * DAY;
const zero = (asset, seconds) => ({ asset, day: day(seconds), interval_start: iso(seconds), interval_end: iso(seconds),
  volume_rune_e8: '0', volume_usd_e2: '0', fees_rune_e8: '0', rune_price_usd: '0', partial: true,
  source: 'liquify-midgard-swaps' });
const amountKeys = ['volume_rune_e8', 'volume_usd_e2', 'fees_rune_e8'];
const valid = (row) => row && amountKeys.every((key) => nonNegativeBaseString(row[key]) !== null)
  && (String(row.fees_rune_e8) === '0' || Number(row.rune_price_usd) > 0);
const feeUsd = (row) => Number(row.fees_rune_e8) / 1e8 * Number(row.rune_price_usd);
const validTailSlice = (row) => row && amountKeys.every((key) => nonNegativeBaseString(row[key]) !== null)
  && (String(row.fees_rune_e8) === '0'
    || (row.fees_usd !== null && row.fees_usd !== undefined && Number.isFinite(Number(row.fees_usd)) && Number(row.fees_usd) >= 0)
    || Number(row.rune_price_usd) > 0);
const tailSliceFeeUsd = (row) => (
  row.fees_usd !== null && row.fees_usd !== undefined && Number.isFinite(Number(row.fees_usd)) && Number(row.fees_usd) >= 0
    ? Number(row.fees_usd)
    : feeUsd(row)
);

function normalizeCoverageHeight(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function buildPeriodBaseRevision({
  asset,
  periodId,
  windowMode,
  exactStart,
  exactEnd,
  coverageHeight,
  valuationBasis,
  volumeRuneE8,
  volumeUsdE2,
  feesRuneE8,
  feesUsd
}) {
  const digest = createHash('sha256').update(JSON.stringify([
    asset,
    periodId,
    windowMode,
    exactStart,
    exactEnd,
    coverageHeight,
    valuationBasis,
    volumeRuneE8,
    volumeUsdE2,
    feesRuneE8,
    feesUsd === null || feesUsd === undefined ? null : Math.round(Number(feesUsd) * 1e8)
  ])).digest('base64url').slice(0, 10);
  return `${exactEnd}#${coverageHeight ?? 0}#${digest}`;
}

function usdCentsForRune(runeE8, runePriceUsd) {
  if (runeE8 === 0n) return 0n;
  const numeric = Number(runePriceUsd);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const priceE12 = BigInt(Math.round(numeric * 1e12));
  if (priceE12 <= 0n) return null;
  return (runeE8 * priceE12 + 500_000_000_000_000_000n) / 1_000_000_000_000_000_000n;
}

// One cumulative current-day prefix replaces the existing live-day query.
export async function fetchPoolAnalysisSnapshot(asset, cutoff, options = {}) {
  if (!Number.isSafeInteger(cutoff) || cutoff <= 0) throw new Error('Invalid snapshot cutoff');
  cutoff = Math.floor(cutoff / POOL_ANALYSIS_SNAPSHOT_SECONDS) * POOL_ANALYSIS_SNAPSHOT_SECONDS;
  const from = midnight(cutoff);
  let head;
  if (from === cutoff) head = zero(asset, cutoff);
  else {
    const params = new URLSearchParams({ pool: asset, from: String(from), to: String(cutoff) });
    options.onRequest?.();
    const payload = await (options.fetchMidgard || fetchMidgard)(`/history/swaps?${params}`, {
      cooldownClient: options.client, ...(options.bases ? { bases: options.bases } : {}),
      validateResponse: (_path, value) => !value?.meta
    });
    const value = payload?.meta;
    if (Number(value?.startTime) !== from || Number(value?.endTime) !== cutoff) {
      throw new Error(`Midgard snapshot bounds do not match ${from}..${cutoff}`);
    }
    head = parsePoolAnalysisSwapInterval(value, { asset, partial: true });
    if (!valid(head)) throw new Error('Incomplete Midgard snapshot amounts');
  }
  if (options.onHead) await options.onHead(head);
  return { asset, cutoff, head };
}

export function combinePoolAnalysisSnapshots({
  asset,
  cutoff,
  head,
  coverageHeight: edgeCoverageHeight = null
}, daily = [], prefixes = [], options = {}) {
  const byDay = new Map(daily.map((row) => [row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day).slice(0, 10), row]));
  const byEnd = new Map(prefixes.map((row) => [new Date(row.bucket_end).getTime() / 1000, row]));
  const byTailWindow = new Map();
  for (const slice of Array.isArray(options?.tailSlices) ? options.tailSlices : []) {
    const startSec = Date.parse(slice?.interval_start) / 1000;
    const endSec = Date.parse(slice?.interval_end) / 1000;
    if (Number.isSafeInteger(startSec) && Number.isSafeInteger(endSec)) {
      byTailWindow.set(`${startSec}:${endSec}`, slice);
    }
  }
  const headSource = String(head?.source || MIDGARD_SWAP_SOURCE);
  const headIsWs = headSource === WS_SWAP_SOURCE;
  const headCoverageHeight = headIsWs
    ? normalizeCoverageHeight(edgeCoverageHeight ?? head?.coverage_height ?? options?.coverageHeight)
    : null;
  const headFeesUsdE16 = nonNegativeBaseString(head?.fees_usd_e16);
  const headFeeUsdValue = tailSliceFeeUsd(head);

  const complete = (row) => valid(row) && !row.partial && Boolean(row.completed_at);
  function completed(from, to, requireFinality = true) {
    const rows = [];
    let missing = 0;
    for (let cursor = from; cursor < to; cursor += DAY) {
      const row = byDay.get(day(cursor));
      if (requireFinality ? complete(row) : valid(row) && !row.partial) rows.push(row); else missing++;
    }
    return { rows, missing };
  }
  return POOL_ANALYSIS_TABLE_PERIODS.map((period) => {
    const from = cutoff - period.days * DAY;
    const boundary = byEnd.get(from);
    const firstDay = byDay.get(day(from));
    const aligned = from === midnight(from);
    const interior = completed(Math.ceil(from / DAY) * DAY, midnight(cutoff));

    // Layer 1: exact local block tail slice [from, midnight(from) + DAY) avoids
    // cross-oracle subtraction altogether within block retention.
    const tailSlice = aligned ? null : byTailWindow.get(`${from}:${midnight(from) + DAY}`);
    const useTailSlice = Boolean(!aligned && validTailSlice(tailSlice) && interior.missing === 0);

    let ready = false;
    let tailVolRune = 0n;
    let tailVolUsd = 0n;
    let tailFeesRune = 0n;
    let tailFeesUsd = 0;
    let valuationBasis = POOL_ANALYSIS_VALUATION_BASIS.COMPLETED_DAYS;
    let wsTailEndSec = null;
    let wsFeesUsdE16 = null;
    let fixedFeesUsd = null;

    if (aligned) {
      ready = interior.missing === 0;
      if (ready) {
        const firstDaySource = String(firstDay?.source || MIDGARD_SWAP_SOURCE);
        if (headIsWs && firstDaySource === WS_SWAP_SOURCE) {
          valuationBasis = POOL_ANALYSIS_VALUATION_BASIS.WS_BLOCK_SWAPS;
          wsTailEndSec = midnight(from) + DAY;
          for (let idx = 1; idx < interior.rows.length; idx += 1) {
            if (String(interior.rows[idx]?.source || MIDGARD_SWAP_SOURCE) !== WS_SWAP_SOURCE) break;
            wsTailEndSec += DAY;
          }
        } else {
          valuationBasis = POOL_ANALYSIS_VALUATION_BASIS.MIDGARD_COMPLETED_DAYS;
        }
      }
    } else if (useTailSlice) {
      ready = true;
      tailVolRune = BigInt(tailSlice.volume_rune_e8);
      tailVolUsd = BigInt(tailSlice.volume_usd_e2);
      tailFeesRune = BigInt(tailSlice.fees_rune_e8);
      tailFeesUsd = tailSliceFeeUsd(tailSlice);
      const tailSliceSource = String(tailSlice.source || WS_SWAP_SOURCE);
      if (headIsWs && tailSliceSource === WS_SWAP_SOURCE) {
        valuationBasis = POOL_ANALYSIS_VALUATION_BASIS.WS_BLOCK_SWAPS;
        wsTailEndSec = midnight(from) + DAY;
        if (period.days === 1 && headFeesUsdE16 !== null) {
          wsTailEndSec = cutoff;
        } else if (period.days > 1) {
          for (const row of interior.rows) {
            if (String(row?.source || MIDGARD_SWAP_SOURCE) !== WS_SWAP_SOURCE) break;
            wsTailEndSec += DAY;
          }
        }
      } else {
        valuationBasis = POOL_ANALYSIS_VALUATION_BASIS.MIXED;
      }
    } else if (interior.missing === 0 && valid(boundary) && complete(firstDay)) {
      const volDiff = BigInt(firstDay.volume_rune_e8) - BigInt(boundary.volume_rune_e8);
      const feesDiff = BigInt(firstDay.fees_rune_e8) - BigInt(boundary.fees_rune_e8);
      const rawUsdDiff = BigInt(firstDay.volume_usd_e2) - BigInt(boundary.volume_usd_e2);
      const boundarySource = boundary.source || MIDGARD_SWAP_SOURCE;
      const firstDaySource = firstDay.source || MIDGARD_SWAP_SOURCE;
      const crossOracle = boundarySource !== firstDaySource;
      if (volDiff >= 0n && feesDiff >= 0n) {
        // Layer 2: same-oracle prefixes keep strict USD monotonicity; when a WS
        // prefix meets a Midgard-sealed day, value negative or zero-RUNE tail USD
        // at the sealed day's RUNE/USD price.
        let resolvedUsd = null;
        if (!crossOracle) {
          resolvedUsd = rawUsdDiff >= 0n ? rawUsdDiff : null;
        } else if (volDiff === 0n) {
          resolvedUsd = 0n;
        } else if (rawUsdDiff < 0n) {
          resolvedUsd = usdCentsForRune(volDiff, firstDay.rune_price_usd);
        } else {
          resolvedUsd = rawUsdDiff;
        }
        if (resolvedUsd !== null) {
          ready = true;
          tailVolRune = volDiff;
          tailVolUsd = resolvedUsd;
          tailFeesRune = feesDiff;
          tailFeesUsd = Number(feesDiff) / 1e8 * Number(firstDay.rune_price_usd);
          valuationBasis = !crossOracle && headSource === firstDaySource && firstDaySource === MIDGARD_SWAP_SOURCE
            ? POOL_ANALYSIS_VALUATION_BASIS.MIDGARD_PREFIX_DIFF
            : POOL_ANALYSIS_VALUATION_BASIS.MIXED;
        }
      }
    }

    let volumeRuneE8;
    let volumeUsdE2;
    let feesRuneE8;
    let estimatedFeesUsd;
    let missing;
    if (ready) {
      const baseRows = [...interior.rows, head];
      missing = 0;
      volumeRuneE8 = (baseRows.reduce((total, row) => total + BigInt(row.volume_rune_e8), 0n) + tailVolRune).toString();
      volumeUsdE2 = (baseRows.reduce((total, row) => total + BigInt(row.volume_usd_e2), 0n) + tailVolUsd).toString();
      feesRuneE8 = (baseRows.reduce((total, row) => total + BigInt(row.fees_rune_e8), 0n) + tailFeesRune).toString();
      const interiorFeesUsd = interior.rows.reduce((total, row) => total + feeUsd(row), 0);
      estimatedFeesUsd = interiorFeesUsd + headFeeUsdValue + tailFeesUsd;
      const tailFeesUsdE16 = useTailSlice ? nonNegativeBaseString(tailSlice?.fees_usd_e16) : null;
      if (valuationBasis === POOL_ANALYSIS_VALUATION_BASIS.WS_BLOCK_SWAPS && tailFeesUsdE16 !== null) {
        if (period.days === 1 && headFeesUsdE16 !== null) {
          wsFeesUsdE16 = (BigInt(tailFeesUsdE16) + BigInt(headFeesUsdE16)).toString();
          fixedFeesUsd = 0;
        } else {
          wsFeesUsdE16 = tailFeesUsdE16;
          fixedFeesUsd = interiorFeesUsd + headFeeUsdValue;
        }
      }
    } else {
      const fallback = completed(midnight(cutoff) - period.days * DAY, midnight(cutoff), false);
      missing = fallback.missing;
      volumeRuneE8 = missing ? null : fallback.rows.reduce((total, row) => total + BigInt(row.volume_rune_e8), 0n).toString();
      volumeUsdE2 = missing ? null : fallback.rows.reduce((total, row) => total + BigInt(row.volume_usd_e2), 0n).toString();
      feesRuneE8 = missing ? null : fallback.rows.reduce((total, row) => total + BigInt(row.fees_rune_e8), 0n).toString();
      estimatedFeesUsd = missing ? null : fallback.rows.reduce((total, row) => total + feeUsd(row), 0);
      valuationBasis = POOL_ANALYSIS_VALUATION_BASIS.COMPLETED_DAYS;
    }
    const start = ready ? from : midnight(cutoff) - period.days * DAY;
    const end = ready ? cutoff : midnight(cutoff);
    const windowMode = ready ? 'rolling' : 'completed-days';
    const exactStart = iso(start);
    const exactEnd = iso(end);
    const periodCoverageHeight = ready ? headCoverageHeight : null;
    const wsTailEnd = wsTailEndSec !== null ? iso(wsTailEndSec) : null;
    const resolvedFeesUsd = estimatedFeesUsd !== null && estimatedFeesUsd >= 0 ? estimatedFeesUsd : null;
    const baseRevision = buildPeriodBaseRevision({
      asset,
      periodId: period.id,
      windowMode,
      exactStart,
      exactEnd,
      coverageHeight: periodCoverageHeight,
      valuationBasis,
      volumeRuneE8,
      volumeUsdE2,
      feesRuneE8,
      feesUsd: resolvedFeesUsd
    });
    return {
      asset,
      period_id: period.id,
      period_days: period.days,
      window_mode: windowMode,
      snapshot_ready: ready,
      snapshot_resolution_seconds: POOL_ANALYSIS_SNAPSHOT_SECONDS,
      window_start: exactStart,
      window_end: exactEnd,
      exact_start: exactStart,
      exact_end: exactEnd,
      first_day: day(start),
      last_day: day(end - 1),
      observed_days: period.days - missing,
      missing_days: missing,
      incomplete: missing > 0,
      volume_rune_e8: volumeRuneE8,
      volume_usd_e2: missing ? null : volumeUsdE2,
      volume_usd: missing ? null : Number(volumeUsdE2) / 100,
      fees_rune_e8: feesRuneE8,
      fees_usd: resolvedFeesUsd,
      ws_fees_usd_e16: wsFeesUsdE16,
      fixed_fees_usd: fixedFeesUsd,
      usd_fee_estimate: true,
      snapshot_cutoff: iso(cutoff),
      source_updated_at: iso(cutoff),
      base_revision: baseRevision,
      coverage_height: periodCoverageHeight,
      valuation_basis: valuationBasis,
      ws_tail_end: wsTailEnd,
      provenance: {
        baseRevision,
        windowMode,
        exactStart,
        exactEnd,
        coverageHeight: periodCoverageHeight,
        valuationBasis,
        wsTailEnd
      }
    };
  });
}
