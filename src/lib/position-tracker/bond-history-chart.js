/**
 * Pure chart model and label-placement helpers for the Thorfolio Bond History
 * chart: per-churn earnings bars (positive rewards up, negative slashes/costs
 * down, plus an optional Pending bar for the in-progress churn) overlaid beneath
 * the RUNE stack and fiat/asset value lines.
 */

import { fromBaseUnit } from '../utils/blockchain.js';
import { isBondEvent } from './bond-history.js';

const BAR_MIN_RUNE = 0.01;
const num = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** Compact numeric bar label matching the earnings-by-churn aesthetic. */
export function formatChurnBarLabel(value) {
  const numeric = num(value);
  const abs = Math.abs(numeric);
  if (abs < 0.1) return '';
  const sign = numeric < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (abs >= 10_000) return `${sign}${(abs / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  if (abs >= 10) return `${sign}${Math.round(abs).toLocaleString('en-US')}`;
  return `${sign}${abs.toFixed(1).replace(/\.0$/, '')}`;
}

function summarizeBarMetrics(points) {
  let maxPos = 0;
  let minNeg = 0;
  let completedNetRune = 0;
  let pendingNetRune = 0;
  let hasPending = false;
  for (const point of points) {
    if (point.positiveRune != null && point.positiveRune > maxPos) maxPos = point.positiveRune;
    if (point.negativeRune != null && point.negativeRune < minNeg) minNeg = point.negativeRune;
    if (point.isPending) {
      hasPending = true;
      pendingNetRune += num(point.netEarnedRune);
    } else {
      completedNetRune += num(point.netEarnedRune);
    }
  }
  const hasNegative = minNeg < 0;
  const hasBars = maxPos > 0 || hasNegative;
  const barAxisBounds = !hasBars
    ? { min: 0, max: 1 }
    : {
      min: hasNegative ? Math.min(minNeg * 1.45, -(maxPos * 0.16)) : 0,
      max: maxPos > 0 ? maxPos * 1.28 : Math.abs(minNeg) * 0.25
    };
  return {
    hasPending,
    hasNegative,
    hasBars,
    completedNetRune,
    pendingNetRune,
    cumulativeNetRune: completedNetRune + pendingNetRune,
    barAxisBounds
  };
}

/**
 * Build aligned chart slots from completed churn history plus the live in-progress
 * churn's accruing award (`Pending`).
 */
export function buildBondHistoryChartModel(entries = [], {
  pendingBondRewardRune = 0,
  pendingOperatorFeeRune = 0,
  liveBondRune = 0,
  runePriceUsd = 0,
  convertValue = (usdValue, _entry) => usdValue,
  convertLiveUsd = (usdValue) => usdValue
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  let cumulativeNetRune = 0;

  const points = list.map((entry, index) => {
    const bondRewardRune = index === 0 ? 0 : fromBaseUnit(num(entry?.reward));
    const bondSlashRune = index === 0 ? 0 : (num(entry?.bondSlash) > 0 ? fromBaseUnit(num(entry.bondSlash)) : 0);
    const operatorFeeRaw = entry?.operatorFee == null ? null : fromBaseUnit(num(entry.operatorFee));
    const operatorFeePos = operatorFeeRaw != null && operatorFeeRaw > 0 ? operatorFeeRaw : 0;
    const netEarnedRune = bondRewardRune + operatorFeePos - bondSlashRune;
    cumulativeNetRune += netEarnedRune;

    const rawPositive = (bondRewardRune > 0 ? bondRewardRune : 0) + operatorFeePos;
    const rawNegative = -(bondSlashRune + (bondRewardRune < 0 ? -bondRewardRune : 0));
    const positiveRune = rawPositive >= BAR_MIN_RUNE ? rawPositive : null;
    const negativeRune = rawNegative <= -BAR_MIN_RUNE ? rawNegative : null;
    const date = entry?.date instanceof Date ? entry.date : new Date(num(entry?.timestampSec) * 1000);

    return {
      label: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
      tooltipTitle: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      isPending: false,
      runeStack: fromBaseUnit(num(entry?.runeStack)),
      currencyValue: convertValue(num(entry?.usdValue), entry),
      bondRewardRune,
      bondSlashRune,
      operatorFeeRune: operatorFeeRaw,
      positiveRune,
      negativeRune,
      netEarnedRune,
      cumulativeNetRune,
      bondChange: isBondEvent(entry?.bondChange) ? num(entry.bondChange) : 0
    };
  });

  const completedNetRune = cumulativeNetRune;
  const pendingBond = num(pendingBondRewardRune);
  const pendingOpFee = Math.max(0, num(pendingOperatorFeeRune));
  const pendingTotal = pendingBond + pendingOpFee;
  const hasPending = points.length > 0 && Math.abs(pendingTotal) >= BAR_MIN_RUNE;

  if (hasPending) {
    cumulativeNetRune += pendingTotal;
    const lastPoint = points[points.length - 1];
    const baseBond = num(liveBondRune) > 0 ? num(liveBondRune) : lastPoint.runeStack;
    // Bond rewards compound inside the bond stack; operator fees pay out to the wallet.
    const projectedStack = baseBond + pendingBond;
    const priceUsd = num(runePriceUsd) > 0
      ? num(runePriceUsd)
      : num(list[list.length - 1]?.runePrice);
    const projectedCurrencyValue = priceUsd > 0
      ? convertLiveUsd(projectedStack * priceUsd)
      : lastPoint.currencyValue;

    const rawPositive = pendingBond >= 0 ? pendingBond + pendingOpFee : pendingOpFee;
    points.push({
      label: 'Pending',
      tooltipTitle: 'Pending · Current churn',
      isPending: true,
      runeStack: projectedStack,
      currencyValue: projectedCurrencyValue,
      bondRewardRune: pendingBond,
      bondSlashRune: 0,
      operatorFeeRune: pendingOpFee > 0 ? pendingOpFee : null,
      positiveRune: rawPositive >= BAR_MIN_RUNE ? rawPositive : null,
      negativeRune: pendingBond <= -BAR_MIN_RUNE ? pendingBond : null,
      netEarnedRune: pendingTotal,
      cumulativeNetRune,
      bondChange: 0
    });
  }

  return {
    points,
    ...summarizeBarMetrics(points),
    isZoomed: false,
    rangeStart: 0,
    rangeEnd: Math.max(0, points.length - 1),
    rangeLabel: ''
  };
}

/**
 * Resolve a local Chart.js x-axis zoom selection (indices within the currently
 * displayed slice) into an index range within the full chart model. Returns
 * `null` when the selection covers the entire history (unzoomed).
 */
export function resolveBondHistoryZoomRange(totalPoints, currentRange, localMin, localMax) {
  const total = Math.max(0, Math.floor(num(totalPoints)));
  if (total < 2) return null;
  const baseStart = currentRange
    ? Math.max(0, Math.min(total - 1, Math.floor(num(currentRange.start))))
    : 0;
  const baseEnd = currentRange
    ? Math.max(baseStart, Math.min(total - 1, Math.floor(num(currentRange.end))))
    : total - 1;
  const visibleCount = baseEnd - baseStart + 1;
  if (visibleCount < 2) return currentRange ? { start: baseStart, end: baseEnd } : null;

  const rawMin = Number(localMin);
  const rawMax = Number(localMax);
  if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax)) {
    return currentRange ? { start: baseStart, end: baseEnd } : null;
  }

  let localStart = Math.max(0, Math.min(visibleCount - 1, Math.floor(Math.min(rawMin, rawMax))));
  let localEnd = Math.max(localStart, Math.min(visibleCount - 1, Math.ceil(Math.max(rawMin, rawMax))));
  if (localStart === localEnd) {
    if (localEnd < visibleCount - 1) localEnd += 1;
    else if (localStart > 0) localStart -= 1;
  }

  const start = baseStart + localStart;
  const end = baseStart + localEnd;
  if (start <= 0 && end >= total - 1) return null;
  return { start, end };
}

/**
 * Slice a full Bond History chart model to an active zoom index range,
 * rescaling the bar axis bounds and visible-range net earnings summary.
 */
export function sliceBondHistoryChartModel(model, zoomRange = null) {
  const allPoints = Array.isArray(model?.points) ? model.points : [];
  if (!allPoints.length || !zoomRange) {
    return {
      ...model,
      points: allPoints,
      isZoomed: false,
      rangeStart: 0,
      rangeEnd: Math.max(0, allPoints.length - 1),
      rangeLabel: ''
    };
  }

  const start = Math.max(0, Math.min(allPoints.length - 1, Math.floor(num(zoomRange.start))));
  const end = Math.max(start, Math.min(allPoints.length - 1, Math.floor(num(zoomRange.end))));
  if (start === 0 && end === allPoints.length - 1) {
    return {
      ...model,
      points: allPoints,
      isZoomed: false,
      rangeStart: 0,
      rangeEnd: allPoints.length - 1,
      rangeLabel: ''
    };
  }

  const points = allPoints.slice(start, end + 1);
  const first = points[0];
  const last = points[points.length - 1];
  const firstLabel = first?.isPending ? 'Pending' : (first?.tooltipTitle || first?.label || '');
  const lastLabel = last?.isPending ? 'Pending' : (last?.tooltipTitle || last?.label || '');
  const rangeLabel = firstLabel && lastLabel && firstLabel !== lastLabel
    ? `${firstLabel} — ${lastLabel}`
    : (firstLabel || lastLabel);

  return {
    points,
    ...summarizeBarMetrics(points),
    isZoomed: true,
    rangeStart: start,
    rangeEnd: end,
    rangeLabel
  };
}

/**
 * Pick non-overlapping bar indices to receive direct numeric value labels.
 * Short histories label most meaningful bars; denser histories highlight
 * Pending, global/local peaks, and notable bars while enforcing horizontal gap.
 */
export function selectBarLabelIndices(points = [], xCoords = [], {
  minGapPx = 30
} = {}) {
  const positiveIndices = new Set();
  const negativeIndices = new Set();
  if (!Array.isArray(points) || !points.length) {
    return { positiveIndices, negativeIndices };
  }

  const maxPos = points.reduce((best, point) => (
    point?.positiveRune != null && point.positiveRune > best ? point.positiveRune : best
  ), 0);

  if (maxPos > 0) {
    const dense = points.length > 18;
    const candidates = [];
    for (let i = 0; i < points.length; i += 1) {
      const val = points[i]?.positiveRune;
      if (!(val > 0) || !formatChurnBarLabel(val)) continue;
      const isPending = Boolean(points[i]?.isPending);
      const prev = points[i - 1]?.positiveRune || 0;
      const next = points[i + 1]?.positiveRune || 0;
      const isLocalPeak = val >= prev && val >= next && (val > prev || val > next);
      const meetsThreshold = isPending
        || (!dense && val >= Math.max(0.5, maxPos * 0.03))
        || (dense && (val >= maxPos * 0.14 || (isLocalPeak && val >= maxPos * 0.07)));
      if (meetsThreshold) {
        candidates.push({ index: i, value: val, priority: isPending ? 2 : isLocalPeak ? 1 : 0 });
      }
    }
    candidates.sort((a, b) => (b.priority - a.priority) || (b.value - a.value) || (b.index - a.index));
    const placedX = [];
    for (const candidate of candidates) {
      const x = xCoords[candidate.index];
      if (Number.isFinite(x) && placedX.some((prevX) => Math.abs(prevX - x) < minGapPx)) continue;
      positiveIndices.add(candidate.index);
      if (Number.isFinite(x)) placedX.push(x);
    }
  }

  const negCandidates = [];
  for (let i = 0; i < points.length; i += 1) {
    const val = points[i]?.negativeRune;
    if (!(val < 0) || !formatChurnBarLabel(val)) continue;
    negCandidates.push({ index: i, magnitude: Math.abs(val) });
  }
  negCandidates.sort((a, b) => (b.magnitude - a.magnitude) || (b.index - a.index));
  const placedNegX = [];
  for (const candidate of negCandidates) {
    const x = xCoords[candidate.index];
    if (Number.isFinite(x) && placedNegX.some((prevX) => Math.abs(prevX - x) < minGapPx)) continue;
    negativeIndices.add(candidate.index);
    if (Number.isFinite(x)) placedNegX.push(x);
  }

  return { positiveIndices, negativeIndices };
}
