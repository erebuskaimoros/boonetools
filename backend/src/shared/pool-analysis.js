import { createHash } from 'node:crypto';
import { getReadModel } from './read-models.js';
import {
  coreSnapshotValue,
  getThorNodeCoreSnapshot,
  isThorNodeCoreSnapshotStale
} from './thornode-core-snapshot.js';
import { normalizeOraclePrices, referenceMappingForAsset } from './pool-dislocation.js';
import {
  loadPoolAnalysisRollingAggregates,
  loadPoolAnalysisSyncStates
} from './pool-analysis-store.js';
import {
  loadExpiringTailFromBlocks,
  loadLiveHeadDeltaFromBlocks,
  parseIsoTimestampNs
} from './pool-analysis-block-swaps.js';

export const POOL_ANALYSIS_MODEL_KEY = 'pool-analysis:v2';
export const POOL_ANALYSIS_SCHEMA_VERSION = 2;
export const POOL_ANALYSIS_TTL_MS = 20 * 60 * 1000;
export const POOL_ANALYSIS_PERIOD_DAYS = 30;
export const POOL_ANALYSIS_TABLE_PERIODS = Object.freeze([
  Object.freeze({ id: '24h', label: '24H', days: 1 }),
  Object.freeze({ id: '7d', label: '7D', days: 7 }),
  Object.freeze({ id: '30d', label: '30D', days: 30 }),
  Object.freeze({ id: '90d', label: '90D', days: 90 }),
  Object.freeze({ id: '1y', label: '1Y', days: 365 })
]);
export const POOL_ANALYSIS_START_DATE = '2021-04-01';

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_SECONDS = 86_400;
const NS_PER_SECOND = 1_000_000_000n;
const NS_PER_MS = 1_000_000n;
const WS_VALUATION_BASIS = 'ws-block-swaps';
const INTEGER = /^\d+$/;

function nonNegativeBigInt(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  const normalized = String(value ?? '').trim();
  return INTEGER.test(normalized) ? BigInt(normalized) : null;
}

function positiveHeight(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function overlayRowFees(row) {
  const e16 = nonNegativeBigInt(row?.fees_usd_e16);
  if (e16 !== null) return { e16, usd: Number(e16) / 1e16 };
  const usd = finite(row?.fees_usd);
  if (usd !== null && usd >= 0) {
    return { e16: BigInt(Math.round(usd * 1e8)) * 100_000_000n, usd };
  }
  return { e16: 0n, usd: 0 };
}

/**
 * Server-authoritative live rolling overlay combining head addition
 * `(coverageHeight, liveHeadHeight]` and exact rolling-tail expiry subtraction
 * `[exactStart, exactStart + (liveHeadTime - exactEnd))` under the Single
 * Valuation Rule (`B7`): only periods whose base is `window_mode === 'rolling'`
 * AND `valuation_basis === 'ws-block-swaps'` with contiguous, complete, priced
 * blocks on BOTH head and expiring tail are overlaid. All others cleanly retain
 * their last proven base window without negative clamping.
 */
export async function applyLivePoolAnalysisOverlay(client, aggregates = [], options = {}) {
  const list = Array.isArray(aggregates) ? [...aggregates] : [];
  if (options.liveOverlay === false || !list.length) {
    return { aggregates: list, liveOverlayCount: 0, throughHeight: null, throughTime: null };
  }
  const hasQuery = Boolean(client && typeof client.query === 'function');
  const loadHeadDelta = options.loadHeadDelta || (hasQuery ? loadLiveHeadDeltaFromBlocks : null);
  const loadExpiringTail = options.loadExpiringTail || (hasQuery ? loadExpiringTailFromBlocks : null);
  if (!loadHeadDelta || !loadExpiringTail) {
    return { aggregates: list, liveOverlayCount: 0, throughHeight: null, throughTime: null };
  }

  const allowedAssets = options.assets instanceof Set ? options.assets : null;
  const candidatesByHeadKey = new Map();

  for (let idx = 0; idx < list.length; idx += 1) {
    const aggregate = list[idx];
    if (!aggregate) continue;
    const asset = assetIdentity(aggregate.asset).asset;
    if (!asset || (allowedAssets && !allowedAssets.has(asset))) continue;
    if (aggregate.window_mode !== 'rolling' || !aggregate.snapshot_ready) continue;
    if (aggregate.stale || aggregate.refresh_error) continue;

    const prov = aggregate.provenance && typeof aggregate.provenance === 'object' ? aggregate.provenance : {};
    const valuationBasis = aggregate.valuation_basis ?? prov.valuationBasis ?? null;
    if (valuationBasis !== WS_VALUATION_BASIS) continue;

    const coverageHeight = positiveHeight(aggregate.coverage_height ?? prov.coverageHeight);
    if (coverageHeight === null) continue;

    const exactStartIso = aggregate.exact_start ?? prov.exactStart ?? aggregate.window_start;
    const exactEndIso = aggregate.exact_end ?? prov.exactEnd ?? aggregate.window_end;
    const exactStartNs = parseIsoTimestampNs(exactStartIso);
    const exactEndNs = parseIsoTimestampNs(exactEndIso);
    if (exactStartNs === null || exactEndNs === null || exactEndNs <= exactStartNs) continue;

    const baseVolRune = nonNegativeBigInt(aggregate.volume_rune_e8);
    const baseFeesRune = nonNegativeBigInt(aggregate.fees_rune_e8);
    const baseVolUsdE2 = nonNegativeBigInt(aggregate.volume_usd_e2)
      ?? (finite(aggregate.volume_usd) !== null && Number(aggregate.volume_usd) >= 0
        ? BigInt(Math.round(Number(aggregate.volume_usd) * 100))
        : null);
    const baseFeesUsd = finite(aggregate.fees_usd);
    const periodDays = Number(aggregate.period_days || 0);
    if (baseVolRune === null || baseFeesRune === null || baseVolUsdE2 === null
      || baseFeesUsd === null || baseFeesUsd < 0
      || !Number.isSafeInteger(periodDays) || periodDays <= 0) {
      continue;
    }

    const explicitWsTailEnd = aggregate.ws_tail_end ?? prov.wsTailEnd ?? null;
    const wsTailEndNs = explicitWsTailEnd
      ? parseIsoTimestampNs(explicitWsTailEnd)
      : periodDays === 1
        ? exactEndNs
        : BigInt((Math.floor(Number(exactStartNs / NS_PER_SECOND) / DAY_SECONDS) + 1) * DAY_SECONDS) * NS_PER_SECOND;
    if (wsTailEndNs === null) continue;

    const headKey = `${coverageHeight}:${exactEndNs.toString()}`;
    let group = candidatesByHeadKey.get(headKey);
    if (!group) {
      group = { coverageHeight, exactEndNs, assets: new Set(), candidates: [] };
      candidatesByHeadKey.set(headKey, group);
    }
    group.assets.add(asset);
    group.candidates.push({
      idx,
      asset,
      aggregate,
      coverageHeight,
      exactStartIso,
      exactEndIso,
      exactStartNs,
      exactEndNs,
      wsTailEndNs,
      baseVolRune,
      baseVolUsdE2,
      baseFeesRune,
      baseFeesUsd
    });
  }

  if (!candidatesByHeadKey.size) {
    return { aggregates: list, liveOverlayCount: 0, throughHeight: null, throughTime: null };
  }

  const headResults = new Map();
  const tailGroups = new Map();

  for (const [headKey, group] of candidatesByHeadKey) {
    let headDelta;
    try {
      headDelta = await loadHeadDelta(client, {
        coverageHeight: group.coverageHeight,
        exactEndNs: group.exactEndNs,
        assets: [...group.assets],
        priceMaxAgeMs: options.priceMaxAgeMs
      });
    } catch {
      headDelta = { ok: false, reason: 'head-query-error' };
    }
    if (!headDelta?.ok || !headDelta.liveHeadTimeNs || !headDelta.liveHeadTime) continue;
    const liveHeadTimeNs = typeof headDelta.liveHeadTimeNs === 'bigint'
      ? headDelta.liveHeadTimeNs
      : parseIsoTimestampNs(headDelta.liveHeadTime);
    if (liveHeadTimeNs === null || liveHeadTimeNs < group.exactEndNs) continue;
    const deltaNs = liveHeadTimeNs - group.exactEndNs;
    headResults.set(headKey, { ...headDelta, liveHeadTimeNs, deltaNs });

    for (const candidate of group.candidates) {
      if (headDelta.unpricedAssets?.has(candidate.asset)) continue;
      const liveTailEndNs = candidate.exactStartNs + deltaNs;
      if (liveTailEndNs > candidate.wsTailEndNs) continue;
      const tailKey = `${candidate.exactStartNs.toString()}:${liveTailEndNs.toString()}`;
      let tailGroup = tailGroups.get(tailKey);
      if (!tailGroup) {
        tailGroup = { fromNs: candidate.exactStartNs, toNs: liveTailEndNs, assets: new Set() };
        tailGroups.set(tailKey, tailGroup);
      }
      tailGroup.assets.add(candidate.asset);
      candidate.tailKey = tailKey;
      candidate.liveTailEndNs = liveTailEndNs;
    }
  }

  const tailResults = new Map();
  for (const [tailKey, tailGroup] of tailGroups) {
    let tailResult;
    try {
      tailResult = await loadExpiringTail(client, {
        fromNs: tailGroup.fromNs,
        toNs: tailGroup.toNs,
        assets: [...tailGroup.assets]
      });
    } catch {
      tailResult = { ok: false, reason: 'tail-query-error' };
    }
    if (tailResult?.ok) tailResults.set(tailKey, tailResult);
  }

  let liveOverlayCount = 0;
  let maxOverlaidHeight = null;
  const overlaidEndMs = [];

  for (const [headKey, group] of candidatesByHeadKey) {
    const headDelta = headResults.get(headKey);
    if (!headDelta) continue;
    for (const candidate of group.candidates) {
      if (!candidate.tailKey) continue;
      if (headDelta.unpricedAssets?.has(candidate.asset)) continue;
      const tailResult = tailResults.get(candidate.tailKey);
      if (!tailResult?.ok || tailResult.unpricedAssets?.has(candidate.asset)) continue;

      const headRow = headDelta.byAsset?.get(candidate.asset);
      const tailRow = tailResult.byAsset?.get(candidate.asset);

      const addVolRune = nonNegativeBigInt(headRow?.volume_rune_e8 ?? '0');
      const addVolUsdE2 = nonNegativeBigInt(headRow?.volume_usd_e2 ?? '0');
      const addFeesRune = nonNegativeBigInt(headRow?.fees_rune_e8 ?? '0');
      const subVolRune = nonNegativeBigInt(tailRow?.volume_rune_e8 ?? '0');
      const subVolUsdE2 = nonNegativeBigInt(tailRow?.volume_usd_e2 ?? '0');
      const subFeesRune = nonNegativeBigInt(tailRow?.fees_rune_e8 ?? '0');
      if (addVolRune === null || addVolUsdE2 === null || addFeesRune === null
        || subVolRune === null || subVolUsdE2 === null || subFeesRune === null) {
        continue;
      }

      // Strictly forbid negative tail subtraction (never clamp valuation drift!).
      const remainingVolRune = candidate.baseVolRune - subVolRune;
      const remainingVolUsdE2 = candidate.baseVolUsdE2 - subVolUsdE2;
      const remainingFeesRune = candidate.baseFeesRune - subFeesRune;
      if (remainingVolRune < 0n || remainingVolUsdE2 < 0n || remainingFeesRune < 0n) {
        continue;
      }

      const addFees = overlayRowFees(headRow);
      const subFees = overlayRowFees(tailRow);
      let liveFeesUsd;
      const baseWsFeesE16 = nonNegativeBigInt(candidate.aggregate.ws_fees_usd_e16);
      const fixedFeesUsd = finite(candidate.aggregate.fixed_fees_usd);
      if (baseWsFeesE16 !== null && fixedFeesUsd !== null && fixedFeesUsd >= 0) {
        const remainingWsFeesE16 = baseWsFeesE16 - subFees.e16;
        if (remainingWsFeesE16 < 0n) continue;
        liveFeesUsd = fixedFeesUsd + Number(remainingWsFeesE16 + addFees.e16) / 1e16;
      } else {
        const remainingFeesUsd = candidate.baseFeesUsd - subFees.usd;
        if (remainingFeesRune === 0n && Math.abs(remainingFeesUsd) <= 1e-9) {
          liveFeesUsd = addFees.usd;
        } else if (remainingFeesUsd < 0) {
          continue;
        } else {
          liveFeesUsd = remainingFeesUsd + addFees.usd;
        }
      }

      const liveVolRune = remainingVolRune + addVolRune;
      const liveVolUsdE2 = remainingVolUsdE2 + addVolUsdE2;
      const liveFeesRune = remainingFeesRune + addFeesRune;
      const liveWindowStartIso = new Date(Number(candidate.liveTailEndNs / NS_PER_MS)).toISOString();
      const liveWindowEndIso = headDelta.liveHeadTime;
      const endMs = Date.parse(liveWindowEndIso);

      list[candidate.idx] = {
        ...candidate.aggregate,
        window_start: liveWindowStartIso,
        window_end: liveWindowEndIso,
        exact_start: liveWindowStartIso,
        exact_end: liveWindowEndIso,
        first_day: liveWindowStartIso.slice(0, 10),
        last_day: Number.isFinite(endMs) ? new Date(endMs - 1).toISOString().slice(0, 10) : candidate.aggregate.last_day,
        volume_rune_e8: liveVolRune.toString(),
        volume_usd_e2: liveVolUsdE2.toString(),
        volume_usd: Number(liveVolUsdE2) / 100,
        fees_rune_e8: liveFeesRune.toString(),
        fees_usd: liveFeesUsd,
        coverage_height: headDelta.liveHeadHeight,
        base_window_start: candidate.exactStartIso,
        base_window_end: candidate.exactEndIso,
        base_coverage_height: candidate.coverageHeight,
        live_overlay: true,
        source_updated_at: liveWindowEndIso,
        provenance: {
          ...(candidate.aggregate.provenance || {}),
          baseRevision: candidate.aggregate.base_revision ?? candidate.aggregate.provenance?.baseRevision ?? null,
          windowMode: 'rolling',
          exactStart: liveWindowStartIso,
          exactEnd: liveWindowEndIso,
          coverageHeight: headDelta.liveHeadHeight,
          valuationBasis: WS_VALUATION_BASIS
        }
      };
      liveOverlayCount += 1;
      if (maxOverlaidHeight === null || headDelta.liveHeadHeight > maxOverlaidHeight) {
        maxOverlaidHeight = headDelta.liveHeadHeight;
      }
      if (Number.isFinite(endMs)) overlaidEndMs.push(endMs);
    }
  }

  return {
    aggregates: list,
    liveOverlayCount,
    throughHeight: maxOverlaidHeight,
    throughTime: overlaidEndMs.length ? new Date(Math.min(...overlaidEndMs)).toISOString() : null
  };
}

export function nonNegativeBaseString(value, fallback = null) {
  const normalized = String(value ?? '').trim();
  return INTEGER.test(normalized) ? BigInt(normalized).toString() : fallback;
}

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function positive(value) {
  const numeric = finite(value);
  return numeric !== null && numeric > 0 ? numeric : null;
}

function dayString(value) {
  const normalized = value instanceof Date
    ? (Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10))
    : String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : '';
}

function dayFromUnix(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0
    ? new Date(seconds * 1000).toISOString().slice(0, 10)
    : '';
}

function isoFromUnix(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0
    ? new Date(seconds * 1000).toISOString()
    : null;
}

function decimal(value) {
  const numeric = finite(value);
  return numeric !== null && numeric >= 0 ? String(value) : null;
}

export function assetIdentity(value) {
  const asset = String(value || '').trim().toUpperCase();
  const separator = asset.indexOf('.');
  const chain = separator > 0 ? asset.slice(0, separator) : '';
  const symbol = separator > 0 ? asset.slice(separator + 1).split('-')[0] : asset;
  return { asset, chain, symbol };
}

export function parsePoolAnalysisSwapInterval(interval = {}, options = {}) {
  const asset = assetIdentity(options.asset).asset;
  const day = options.day || dayFromUnix(interval.startTime ?? interval.start_time);
  if (!asset || !day) throw new Error('Pool swap interval requires an asset and UTC day');
  return {
    asset,
    day,
    volume_rune_e8: nonNegativeBaseString(interval.totalVolume ?? interval.total_volume, null),
    volume_usd_e2: nonNegativeBaseString(interval.totalVolumeUSD ?? interval.total_volume_usd, null),
    fees_rune_e8: nonNegativeBaseString(interval.totalFees ?? interval.total_fees, null),
    rune_price_usd: decimal(interval.runePriceUSD ?? interval.rune_price_usd),
    interval_start: isoFromUnix(interval.startTime ?? interval.start_time),
    interval_end: isoFromUnix(interval.endTime ?? interval.end_time),
    partial: Boolean(options.partial),
    source: options.source || 'liquify-midgard-swaps'
  };
}

export function parsePoolAnalysisDepthInterval(interval = {}, options = {}) {
  const asset = assetIdentity(options.asset).asset;
  const day = dayFromUnix(interval.startTime);
  if (!asset || !day) throw new Error('Pool depth interval requires an asset and UTC day');
  return {
    asset,
    day,
    rune_depth_e8: nonNegativeBaseString(interval.runeDepth),
    asset_depth_e8: nonNegativeBaseString(interval.assetDepth),
    asset_price_usd: decimal(interval.assetPriceUSD),
    interval_end: isoFromUnix(interval.endTime),
    partial: Boolean(options.partial),
    source: 'liquify-midgard-depths'
  };
}

function historicalDepthUsd(row) {
  const assetDepth = nonNegativeBaseString(row.asset_depth_e8);
  const runeDepth = nonNegativeBaseString(row.rune_depth_e8);
  if (assetDepth === '0' && runeDepth === '0') return 0;
  const price = positive(row.asset_price_usd);
  return assetDepth === null || assetDepth === '0' || price === null
    ? null : 2 * (Number(assetDepth) / 1e8) * price;
}

function divideBase(numerator, denominator, multiplier = 1) {
  const top = finite(numerator);
  const bottom = positive(denominator);
  return top === null || top < 0 || bottom === null ? null : (top / bottom) * multiplier;
}

function annualize(value, coveredDays, periodDays = POOL_ANALYSIS_PERIOD_DAYS) {
  const numeric = finite(value);
  return numeric === null || coveredDays < Math.ceil(periodDays * 0.9)
    ? null
    : numeric * (365 / periodDays);
}

function sourceTime(...values) {
  const timestamps = values.map((value) => Date.parse(String(value || ''))).filter(Number.isFinite);
  return timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : null;
}

function validHistoryDay(value) {
  const day = dayString(value);
  const timestamp = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === day ? day : '';
}

function historyStartByAsset(syncStates) {
  return new Map(syncStates.map((state) => {
    const supplied = [state.first_day, state.history_start_day].filter((value) => value !== null && value !== undefined && value !== '');
    const days = supplied.map(validHistoryDay);
    // Unknown or malformed anchors must not turn a collection gap into youth.
    const start = days.length && days.every(Boolean) ? days.sort()[0] : '';
    return [assetIdentity(state.asset).asset, start];
  }));
}

function periodCoverage(aggregate, period, coveredDays, historyStart, assetAggregates) {
  let expectedDays = period.days;
  const end = Date.parse(aggregate.window_end);
  const start = Date.parse(aggregate.window_start);
  const history = Date.parse(`${historyStart}T00:00:00Z`);
  // Exact rolling snapshots already require a complete full-length window.
  // Only the completed-day fallback can legitimately be shorter for a new pool.
  const olderEvidence = [...assetAggregates.values()].some((row) => row.window_mode !== 'rolling'
    && validHistoryDay(row.first_day) && validHistoryDay(row.first_day) < historyStart);
  if (historyStart && !olderEvidence && (aggregate.window_mode || 'completed-days') === 'completed-days'
    && Number.isFinite(end) && end % DAY_MS === 0 && end - start === period.days * DAY_MS
    && history > start && history <= end) {
    const availableDays = (end - history) / DAY_MS;
    if (coveredDays <= availableDays) expectedDays = availableDays;
  }
  const shortHistory = expectedDays < period.days;
  return {
    first_day: dayString(aggregate.first_day),
    last_day: dayString(aggregate.last_day),
    observed_days: coveredDays,
    expected_days: expectedDays,
    missing_days: Math.max(0, expectedDays - coveredDays),
    requested_days: period.days,
    history_start_day: historyStart || null,
    short_history: shortHistory
  };
}

export function buildPoolAnalysisRows({
  pools = [],
  oraclePayload = {},
  networkPayload = {},
  aggregates = [],
  syncStates = []
} = {}) {
  const historyStarts = historyStartByAsset(syncStates);
  const aggregatesByAsset = new Map();
  for (const aggregate of aggregates) {
    const asset = assetIdentity(aggregate.asset).asset;
    const periodId = String(aggregate.period_id || '30d').toLowerCase();
    if (!asset) continue;
    if (!aggregatesByAsset.has(asset)) aggregatesByAsset.set(asset, new Map());
    aggregatesByAsset.get(asset).set(periodId, aggregate);
  }
  const oracles = normalizeOraclePrices(oraclePayload);
  const oracleRunePriceUsd = positive(oracles.get('RUNE'));
  const networkRunePriceBase = positive(networkPayload?.rune_price_in_tor);
  const networkRunePriceUsd = networkRunePriceBase === null ? null : networkRunePriceBase / 1e8;
  const runePriceUsd = oracleRunePriceUsd ?? networkRunePriceUsd;

  return (Array.isArray(pools) ? pools : [])
    .filter((pool) => ['available', 'staged'].includes(String(pool?.status || '').toLowerCase()))
    .map((pool) => {
      const identity = assetIdentity(pool.asset);
      const assetAggregates = aggregatesByAsset.get(identity.asset) || new Map();
      const balanceRune = nonNegativeBaseString(pool.balance_rune, null);
      const balanceAsset = nonNegativeBaseString(pool.balance_asset, null);
      const volume24hRune = nonNegativeBaseString(pool.volume_rune, null);
      const poolPriceUsd = positive(pool.asset_tor_price) === null
        ? null
        : Number(pool.asset_tor_price) / 1e8;
      const oracleSymbol = referenceMappingForAsset(identity.asset).oracle;
      const oraclePriceUsd = oracleSymbol ? positive(oracles.get(oracleSymbol)) : null;
      const oneSidedDepthUsd = balanceRune && runePriceUsd
        ? (Number(balanceRune) / 1e8) * runePriceUsd
        : null;
      const periodMetrics = Object.fromEntries(POOL_ANALYSIS_TABLE_PERIODS.map((period) => {
        const aggregate = assetAggregates.get(period.id) || {};
        const volumeRune = nonNegativeBaseString(aggregate.volume_rune_e8, null);
        const feesRune = nonNegativeBaseString(aggregate.fees_rune_e8, null);
        const coveredDays = Math.max(0, Number(aggregate.observed_days) || 0);
        const coverage = periodCoverage(aggregate, period, coveredDays, historyStarts.get(identity.asset), assetAggregates);
        const annualizedFeesRune = annualize(
          feesRune === null ? null : Number(feesRune) / 1e8,
          coveredDays,
          period.days
        );
        return [period.id, {
          id: period.id,
          days: period.days,
          window_start: aggregate.window_start || null,
          window_end: aggregate.window_end || null,
          window_mode: aggregate.window_mode || 'completed-days',
          snapshot_ready: Boolean(aggregate.snapshot_ready),
          snapshot_resolution_seconds: 900,
          live_overlay: Boolean(aggregate.live_overlay),
          base_revision: aggregate.base_revision ?? aggregate.provenance?.baseRevision ?? null,
          coverage_height: positiveHeight(aggregate.coverage_height ?? aggregate.provenance?.coverageHeight),
          valuation_basis: aggregate.valuation_basis ?? aggregate.provenance?.valuationBasis ?? null,
          base_cutoff: aggregate.snapshot_cutoff || null,
          stale: aggregate.stale ?? false,
          incomplete: coverage.short_history ? coverage.missing_days > 0 : aggregate.incomplete ?? coveredDays < period.days,
          usd_fee_estimate: true,
          volume_rune_e8: volumeRune,
          volume_usd: finite(aggregate.volume_usd),
          fees_rune_e8: feesRune,
          fees_usd: finite(aggregate.fees_usd),
          fee_depth_percent: divideBase(feesRune, balanceRune, 50),
          fee_volume_percent: divideBase(feesRune, volumeRune, 100),
          volume_depth_percent: coveredDays > 0
            ? divideBase(volumeRune, balanceRune, 50)
            : null,
          annualized_fees_rune: annualizedFeesRune,
          annualized_fees_usd: annualize(aggregate.fees_usd, coveredDays, period.days),
          annualized_fee_rate_percent: annualizedFeesRune === null || balanceRune === null
            ? null
            : divideBase(annualizedFeesRune, (Number(balanceRune) / 1e8) * 2, 100),
          coverage
        }];
      }));
      const defaultMetrics = periodMetrics['30d'];
      return {
        asset: identity.asset,
        chain: identity.chain,
        symbol: identity.symbol,
        status: String(pool.status || ''),
        trading_halted: Boolean(pool.trading_halted),
        price_usd: poolPriceUsd,
        oracle_symbol: oracleSymbol,
        oracle_price_usd: oraclePriceUsd,
        oracle_deviation_percent: poolPriceUsd && oraclePriceUsd
          ? ((poolPriceUsd / oraclePriceUsd) - 1) * 100
          : null,
        depth_usd: oneSidedDepthUsd,
        total_depth_usd: oneSidedDepthUsd === null ? null : oneSidedDepthUsd * 2,
        balance_asset_e8: balanceAsset,
        balance_rune_e8: balanceRune,
        volume_24h_rune_e8: volume24hRune,
        volume_24h_usd: volume24hRune && runePriceUsd
          ? (Number(volume24hRune) / 1e8) * runePriceUsd
          : null,
        period_volume_rune_e8: defaultMetrics.volume_rune_e8,
        period_volume_usd: defaultMetrics.volume_usd,
        period_fees_rune_e8: defaultMetrics.fees_rune_e8,
        period_fees_usd: defaultMetrics.fees_usd,
        fee_depth_percent: defaultMetrics.fee_depth_percent,
        fee_volume_percent: defaultMetrics.fee_volume_percent,
        volume_depth_percent: defaultMetrics.volume_depth_percent,
        annualized_fees_rune: defaultMetrics.annualized_fees_rune,
        annualized_fees_usd: defaultMetrics.annualized_fees_usd,
        annualized_fee_rate_percent: defaultMetrics.annualized_fee_rate_percent,
        coverage: defaultMetrics.coverage,
        period_metrics: periodMetrics
      };
    })
    .sort((left, right) => (right.depth_usd ?? -1) - (left.depth_usd ?? -1));
}

export async function buildPoolAnalysisReadModel(client, options = {}) {
  const nowValue = typeof options.now === 'function' ? options.now() : options.now;
  const now = nowValue instanceof Date ? nowValue : new Date(nowValue || Date.now());
  const currentDay = now.toISOString().slice(0, 10);
  const [core, aggregates, syncStates] = await Promise.all([
    (options.getCoreSnapshot || getThorNodeCoreSnapshot)({ client, allowStale: true }),
    (options.loadAggregates || loadPoolAnalysisRollingAggregates)(
      client,
      now.toISOString(),
      POOL_ANALYSIS_TABLE_PERIODS
    ),
    (options.loadSyncStates || loadPoolAnalysisSyncStates)(client)
  ]);
  const pools = coreSnapshotValue(core, 'pools', []);
  const oraclePayload = coreSnapshotValue(core, 'oracle_prices', {});
  const networkPayload = coreSnapshotValue(core, 'network', {});
  const oracleRunePriceUsd = positive(normalizeOraclePrices(oraclePayload).get('RUNE'));
  const networkRunePriceBase = positive(networkPayload?.rune_price_in_tor);
  const networkRunePriceUsd = networkRunePriceBase === null ? null : networkRunePriceBase / 1e8;
  const runePriceUsd = oracleRunePriceUsd ?? networkRunePriceUsd;
  const runePriceSource = oracleRunePriceUsd !== null
    ? 'oracle_prices'
    : networkRunePriceUsd !== null
      ? 'network'
      : null;
  const rawDepthAsOf = core?.payload?.field_meta?.pools?.fetched_at
    || core?.sourceUpdatedAt
    || core?.payload?.source_updated_at
    || core?.payload?.as_of
    || null;
  const depthAsOf = Number.isFinite(Date.parse(String(rawDepthAsOf || '')))
    ? new Date(Date.parse(String(rawDepthAsOf))).toISOString()
    : null;
  const activePoolAssets = new Set(
    (Array.isArray(pools) ? pools : [])
      .filter((pool) => ['available', 'staged'].includes(String(pool?.status || '').toLowerCase()))
      .map((pool) => assetIdentity(pool.asset).asset)
      .filter(Boolean)
  );
  const overlay = await applyLivePoolAnalysisOverlay(client, aggregates, {
    ...options,
    assets: activePoolAssets
  });
  const effectiveAggregates = overlay.aggregates;
  const rows = buildPoolAnalysisRows({
    pools,
    oraclePayload,
    networkPayload,
    aggregates: effectiveAggregates,
    syncStates
  });
  if (!rows.length) throw new Error('Pool Analysis found no Available or Staged pools');
  const warnings = [];
  if (isThorNodeCoreSnapshotStale(core, ['pools', runePriceSource || 'oracle_prices'])) {
    warnings.push('Current THORNode pool or RUNE price state is stale');
  }
  if (runePriceSource === 'network') {
    warnings.push('Using THORNode network RUNE price fallback because the oracle RUNE price is unavailable');
  }
  const syncErrors = syncStates.filter((row) => row.last_error);
  if (syncErrors.length) warnings.push(`${syncErrors.length} pool history sync(s) reported an error`);
  const incomplete = rows.filter((row) => (
    row.period_metrics['30d'].coverage.missing_days > 0
  )).length;
  if (incomplete) warnings.push(`${incomplete} pool(s) have incomplete 30-day history coverage`);
  const currentAssets = new Set(rows.map((row) => row.asset));
  const currentAggregates = effectiveAggregates.filter((row) => currentAssets.has(row.asset));
  const ends = currentAggregates.map((row) => Date.parse(row.snapshot_cutoff)).filter(Number.isFinite);
  const baseCutoff = ends.length ? new Date(Math.min(...ends)).toISOString() : null;
  const throughTime = overlay.throughTime || baseCutoff;
  const rollingAggregates = currentAggregates.filter((row) => row.window_mode === 'rolling');
  const baseHeights = rollingAggregates
    .map((row) => positiveHeight(row.coverage_height ?? row.provenance?.coverageHeight))
    .filter((h) => h !== null);
  const throughHeight = overlay.throughHeight ?? (baseHeights.length ? Math.max(...baseHeights) : null);
  const hasWsRolling = rollingAggregates.some((row) => String(row.snapshot_source || '').startsWith('thorchain-block-swaps'));
  const hasMidgardRolling = rollingAggregates.some((row) => String(row.snapshot_source || '').startsWith('liquify-midgard'));
  const historySource = hasWsRolling && !hasMidgardRolling
    ? 'thorchain-block-swaps:quarter-hour-prefixes+liquify-midgard:completed-days'
    : hasWsRolling && hasMidgardRolling
      ? 'thorchain-block-swaps+liquify-midgard:quarter-hour-prefixes+completed-days'
      : 'liquify-midgard:quarter-hour-prefixes+completed-days';
  const stalePeriods = rows.filter((row) => Object.values(row.period_metrics).some((period) => period.stale)).length;
  if (stalePeriods) warnings.push(`${stalePeriods} pool(s) have stale or unavailable rolling periods`);
  const generatedAt = now.toISOString();
  const sourceUpdatedAt = sourceTime(
    core?.sourceUpdatedAt,
    core?.payload?.source_updated_at,
    depthAsOf,
    overlay.throughTime,
    ...effectiveAggregates.map((row) => row.source_updated_at),
    ...syncStates.map((row) => row.updated_at)
  );
  const revisionDigest = createHash('sha256').update(JSON.stringify({
    rune_price_usd: runePriceUsd,
    depth_as_of: depthAsOf,
    through_height: throughHeight,
    through_time: throughTime,
    base_cutoff: baseCutoff,
    warnings,
    pools: rows
  })).digest('base64url').slice(0, 12);
  const modelRevision = `${throughTime || depthAsOf || generatedAt}#${throughHeight ?? 0}#${revisionDigest}`;
  return {
    payload: {
      schema_version: POOL_ANALYSIS_SCHEMA_VERSION,
      as_of: generatedAt,
      model_revision: modelRevision,
      depth_as_of: depthAsOf,
      live: {
        active: overlay.liveOverlayCount > 0,
        through_height: throughHeight,
        through_time: throughTime,
        model_revision: modelRevision,
        base_cutoff: baseCutoff,
        depth_as_of: depthAsOf
      },
      period: {
        id: '30d',
        days: POOL_ANALYSIS_PERIOD_DAYS,
        mode: 'bucketed',
        snapshot_resolution_seconds: 900,
        through_time: throughTime,
        through_day: throughTime?.slice(0, 10) || currentDay,
        base_cutoff: baseCutoff,
        available: POOL_ANALYSIS_TABLE_PERIODS
      },
      rune_price_usd: runePriceUsd,
      pools: rows,
      sources: {
        current: runePriceSource
          ? `thornode-core:pools+${runePriceSource}`
          : 'thornode-core:pools',
        history: historySource
      },
      warnings
    },
    generatedAt,
    sourceUpdatedAt,
    metadata: {
      partial: warnings.length > 0,
      warnings,
      model_revision: modelRevision,
      live_overlay_periods: overlay.liveOverlayCount,
      through_height: throughHeight,
      through_time: throughTime,
      base_cutoff: baseCutoff,
      depth_as_of: depthAsOf
    },
    stats: {
      pools: rows.length,
      incomplete_pools: incomplete,
      sync_errors: syncErrors.length,
      live_overlay_periods: overlay.liveOverlayCount
    }
  };
}

export function buildPoolAnalysisSeries(rows = [], options = {}) {
  const range = options.range === 'all' ? 'all' : '30d';
  const asOfDay = dayString(options.asOf) || new Date().toISOString().slice(0, 10);
  const cutoffMs = Date.parse(`${asOfDay}T00:00:00Z`) - ((POOL_ANALYSIS_PERIOD_DAYS - 1) * DAY_MS);
  let cumulativeFees = 0n;
  let cumulativeFeesUsd = 0;
  let usdComplete = true;
  const normalized = [...rows]
    .sort((left, right) => dayString(left.day).localeCompare(dayString(right.day)))
    .map((row) => {
      const day = dayString(row.day);
      const feesBase = nonNegativeBaseString(row.fees_rune_e8, null);
      const volumeBase = nonNegativeBaseString(row.volume_rune_e8, null);
      const volumeUsdCents = nonNegativeBaseString(row.volume_usd_e2, null);
      const runePrice = finite(row.rune_price_usd);
      if (feesBase !== null) cumulativeFees += BigInt(feesBase);
      const feeRune = feesBase === null ? null : Number(feesBase) / 1e8;
      const explicitFeeUsd = finite(row.fees_usd);
      const feeUsd = explicitFeeUsd !== null && explicitFeeUsd >= 0
        ? explicitFeeUsd
        : (feeRune === null || runePrice === null ? null : feeRune * runePrice);
      if (feesBase !== null && BigInt(feesBase) > 0n && feeUsd === null) usdComplete = false;
      if (feeUsd !== null) cumulativeFeesUsd += feeUsd;
      return {
        day,
        volume_rune_e8: volumeBase,
        volume_usd: volumeUsdCents === null ? null : Number(volumeUsdCents) / 100,
        fees_rune_e8: feesBase,
        fees_usd: feeUsd,
        cumulative_fees_rune_e8: feesBase === null ? null : cumulativeFees.toString(),
        cumulative_fees_usd: feesBase !== null && usdComplete ? cumulativeFeesUsd : null,
        depth_usd: historicalDepthUsd(row),
        depth_partial: Boolean(row.depth_partial),
        depth_source: row.depth_source || null,
        depth_updated_at: row.depth_updated_at || null,
        rune_price_usd: runePrice,
        partial: Boolean(row.partial),
        source: String(row.source || '')
      };
    });
  const selectedObserved = range === 'all'
    ? normalized
    : normalized.filter((row) => Date.parse(`${row.day}T00:00:00Z`) >= cutoffMs);
  const missingDays = [];
  const selected = [];
  for (let index = 0; index < selectedObserved.length; index += 1) {
    const row = selectedObserved[index];
    if (index > 0) {
      let cursor = Date.parse(`${selectedObserved[index - 1].day}T00:00:00Z`) + DAY_MS;
      const end = Date.parse(`${row.day}T00:00:00Z`);
      while (cursor < end && missingDays.length < 3660) {
        const missingDay = new Date(cursor).toISOString().slice(0, 10);
        missingDays.push(missingDay);
        selected.push({
          day: missingDay,
          volume_rune_e8: null,
          volume_usd: null,
          fees_rune_e8: null,
          fees_usd: null,
          cumulative_fees_rune_e8: null,
          cumulative_fees_usd: null,
          depth_usd: null,
          depth_partial: false,
          depth_source: null,
          depth_updated_at: null,
          rune_price_usd: null,
          partial: false,
          source: 'missing'
        });
        cursor += DAY_MS;
      }
    }
    selected.push(row);
  }
  return {
    range,
    points: selected,
    coverage: {
      first_indexed_day: normalized[0]?.day || '',
      first_displayed_day: selected[0]?.day || '',
      last_day: selected.at(-1)?.day || '',
      observed_days: selectedObserved.length,
      missing_days: [...new Set([...missingDays, ...selectedObserved
        .filter((row) => row.source === 'missing').map((row) => row.day)])].sort(),
      depth_missing_days: selected.filter((row) => row.depth_usd === null).map((row) => row.day)
    }
  };
}

export async function getPoolAnalysisReadModel(options = {}) {
  return getReadModel(POOL_ANALYSIS_MODEL_KEY, { ...options, allowStale: true });
}
