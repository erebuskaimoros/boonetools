export const DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS = 6;
export const MIN_OBSERVED_BLOCK_TIME_SECONDS = 3;
export const MAX_OBSERVED_BLOCK_TIME_SECONDS = 12;
export const MIN_OBSERVED_CHURN_BLOCKS = 50;

function finitePositive(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

/**
 * Resolve observed average THORChain seconds/block from the most recent churn
 * anchor up to the current block height & timestamp. Falls back to the nominal
 * 6s/block target when churn timestamps are unavailable, estimated, or too recent.
 */
export function resolveObservedBlockTimeSeconds({
  currentHeight = 0,
  anchorTimeMs = 0,
  lastChurnHeight = 0,
  lastChurnTimestampMs = 0,
  churnTimestampEstimated = false,
  fallbackSeconds = DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS
} = {}) {
  const fallback = finitePositive(fallbackSeconds) || DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS;
  if (churnTimestampEstimated) return fallback;
  const height = Math.trunc(finitePositive(currentHeight));
  const anchorMs = finitePositive(anchorTimeMs);
  const churnHeight = Math.trunc(finitePositive(lastChurnHeight));
  const churnMs = finitePositive(lastChurnTimestampMs);
  if (!height || !anchorMs || !churnHeight || !churnMs) return fallback;

  const elapsedBlocks = height - churnHeight;
  const elapsedSeconds = (anchorMs - churnMs) / 1_000;
  if (elapsedBlocks <= MIN_OBSERVED_CHURN_BLOCKS || elapsedSeconds <= 0) {
    return fallback;
  }

  return Math.min(
    MAX_OBSERVED_BLOCK_TIME_SECONDS,
    Math.max(MIN_OBSERVED_BLOCK_TIME_SECONDS, elapsedSeconds / elapsedBlocks)
  );
}

/**
 * Extract the latest valid Midgard churn record (`height` and `timestampMs` in ms)
 * from a `/v2/churns` array.
 */
export function resolveLatestChurnAnchor(churns = []) {
  if (!Array.isArray(churns) || churns.length === 0) {
    return { lastChurnHeight: 0, lastChurnTimestampMs: 0 };
  }
  let bestHeight = 0;
  let bestTimestampMs = 0;
  for (const row of churns) {
    const height = Math.trunc(finitePositive(row?.height));
    if (height <= bestHeight) continue;
    bestHeight = height;
    const rawDate = Number(row?.date);
    bestTimestampMs = Number.isFinite(rawDate) && rawDate > 0
      ? Math.floor(rawDate / 1_000_000)
      : 0;
  }
  return { lastChurnHeight: bestHeight, lastChurnTimestampMs: bestTimestampMs };
}

/**
 * Estimate blocks remaining, seconds remaining, and ETA timestamp (ms) to a
 * future THORChain block height anchored at `anchorTimeMs` (the block timestamp
 * of `currentHeight`, avoiding client wall-clock drift between head ticks).
 */
export function estimateTargetHeightCountdown({
  targetHeight = 0,
  currentHeight = 0,
  anchorTimeMs = 0,
  secondsPerBlock = DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS
} = {}) {
  const target = Math.trunc(finitePositive(targetHeight));
  const current = Math.trunc(finitePositive(currentHeight));
  const anchorMs = finitePositive(anchorTimeMs);
  const spb = finitePositive(secondsPerBlock) || DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS;

  const blocksRemaining = target > current && current > 0 ? target - current : 0;
  const secondsRemaining = blocksRemaining * spb;
  const etaMs = target > 0 && current > 0 && anchorMs > 0
    ? Math.round(anchorMs + (secondsRemaining * 1_000))
    : 0;

  return {
    targetHeight: target,
    currentHeight: current,
    blocksRemaining,
    secondsRemaining,
    secondsPerBlock: spb,
    etaMs
  };
}

export function formatCountdownTimer(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const mins = Math.floor((total % 3_600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (days > 0) return `${days}d ${pad(hours)}h ${pad(mins)}m ${pad(secs)}s`;
  if (hours > 0) return `${pad(hours)}h ${pad(mins)}m ${pad(secs)}s`;
  return `${pad(mins)}m ${pad(secs)}s`;
}
