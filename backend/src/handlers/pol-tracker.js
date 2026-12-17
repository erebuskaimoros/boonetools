import { error, json } from '../lib/http.js';
import { config } from '../lib/config.js';
import {
  POL_TRACKER_TCY_CLAIM_MODULE,
  POL_TRACKER_TCY_TOTAL_SUPPLY
} from '../../../shared/pol-tracker/model.js';
import { createReadModelEtag } from '../shared/read-models.js';
import { getPolTrackerReadModel } from '../shared/pol-tracker.js';
import { getSystemIncomePolReadModel } from '../shared/system-income-pol.js';
import { getThorNodeCoreSnapshot } from '../shared/thornode-core-snapshot.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function dayString(value) {
  const normalized = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : '';
}

function resolvedNow(value) {
  const resolved = typeof value === 'function' ? value() : value;
  const parsed = resolved instanceof Date ? resolved : new Date(resolved || Date.now());
  return Number.isFinite(parsed.getTime()) ? parsed : new Date();
}

function expectedSourceDay(now, headLagDays = config.polTrackerHeadLagDays) {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const lagDays = Math.max(0, Math.trunc(Number(headLagDays)) || 0);
  return new Date(midnight - ((lagDays + 1) * DAY_MS)).toISOString().slice(0, 10);
}

function lagDays(targetDay, sourceDay) {
  const target = Date.parse(`${dayString(targetDay)}T00:00:00Z`);
  const source = Date.parse(`${dayString(sourceDay)}T00:00:00Z`);
  if (!Number.isFinite(target) || !Number.isFinite(source)) return 0;
  return Math.max(0, Math.round((target - source) / DAY_MS));
}

function sourceFreshness(payload = {}, options = {}) {
  const targetDay = expectedSourceDay(
    resolvedNow(options.now),
    options.headLagDays ?? config.polTrackerHeadLagDays
  );
  const coverage = payload.coverage && typeof payload.coverage === 'object'
    ? payload.coverage
    : null;
  const endDay = dayString(payload.end_date)
    || dayString(coverage?.last_day)
    || dayString(payload.latest?.day);
  const latestDay = dayString(coverage?.last_day)
    || dayString(payload.latest?.day)
    || endDay;
  const scopeLagDays = lagDays(targetDay, endDay);
  const sourceLagDays = Math.max(scopeLagDays, lagDays(targetDay, latestDay));
  const effectiveCoverage = coverage ? {
    ...coverage,
    expected_days: Math.max(0, Number(coverage.expected_days) || 0) + scopeLagDays,
    missing_days: Math.max(0, Number(coverage.missing_days) || 0) + scopeLagDays
  } : coverage;
  return {
    targetDay,
    sourceLagDays,
    stale: Boolean((endDay || latestDay) && sourceLagDays > 0),
    coverage: effectiveCoverage
  };
}

function headerValue(request, name) {
  const normalized = String(name || '').toLowerCase();
  return String(request?.headers?.[normalized] ?? request?.headers?.get?.(name) ?? '');
}
function etagMatches(request, etag) {
  return headerValue(request, 'if-none-match')
    .split(',')
    .map((value) => value.trim())
    .includes(etag);
}

function e8Integer(value) {
  const normalized = String(value ?? '').trim();
  return /^\d+$/.test(normalized) ? BigInt(normalized) : null;
}

function e8Number(value) {
  const amount = e8Integer(value);
  return amount === null ? null : Number(amount) / 1e8;
}

function twoSidedE8Number(firstLeg, secondLeg) {
  const first = e8Integer(firstLeg);
  const second = e8Integer(secondLeg);
  if (first === null || second === null) return null;
  return Number(first + second) / 1e8;
}

function currentSystemIncomePol(model) {
  const payload = model?.payload;
  const summary = payload?.summary;
  if (!summary || typeof summary !== 'object') return null;
  return {
    as_of: payload.as_of || model.sourceUpdatedAt || model.generatedAt || null,
    // The two LP legs are reconciled independently. Rebuild the position from
    // them here so a missing aggregate can never turn the public current value
    // into a one-sided RUNE-only valuation.
    position_rune: twoSidedE8Number(
      summary.total_rune_held_e8,
      summary.total_asset_value_rune_e8
    ),
    position_usd: twoSidedE8Number(
      summary.total_rune_held_usd_e8,
      summary.total_asset_value_usd_e8
    ),
    rune_leg_usd: e8Number(summary.total_rune_held_usd_e8),
    asset_leg_usd: e8Number(summary.total_asset_value_usd_e8)
  };
}

async function loadCurrentSystemIncomePol(options) {
  const loadModel = options.getSystemIncomePolReadModel
    || (options.getReadModel ? null : getSystemIncomePolReadModel);
  if (!loadModel) return null;
  try {
    return await loadModel();
  } catch {
    // Completed-day history remains useful while the independent live read
    // model is absent, warming, or temporarily unavailable.
    return null;
  }
}

function currentProtocolOwnedTcy(coreModel) {
  const payload = coreModel?.payload;
  if (!payload || typeof payload !== 'object') return null;
  const ownedE8 = e8Integer(payload.tcy_protocol_owned?.amount);
  if (ownedE8 === null) return null;

  const pools = Array.isArray(payload.pools) ? payload.pools : [];
  const tcyPool = pools.find((pool) => String(pool?.asset || '').trim().toUpperCase() === 'THOR.TCY') || null;
  const priceE8 = e8Integer(tcyPool?.asset_tor_price);
  const valueUsdE8 = ownedE8 === 0n
    ? 0n
    : priceE8 !== null && priceE8 > 0n
      ? (ownedE8 * priceE8) / 100_000_000n
      : null;

  const claimCoins = Array.isArray(payload.tcy_claim_module?.coins) ? payload.tcy_claim_module.coins : null;
  const claimCoin = (denom) => {
    if (!claimCoins) return null;
    const match = claimCoins.find((coin) => String(coin?.denom || '').trim().toLowerCase() === denom);
    return match ? e8Integer(match.amount) : 0n;
  };
  const claimModuleTcyE8 = claimCoin('tcy');
  const pendingRuneE8 = claimCoin('rune');
  const unclaimedClaimerTcyE8 = claimModuleTcyE8 !== null
    ? (claimModuleTcyE8 >= ownedE8 ? claimModuleTcyE8 - ownedE8 : 0n)
    : null;
  const tcy = Number(ownedE8) / 1e8;

  return {
    as_of: payload.field_meta?.tcy_protocol_owned?.fetched_at || payload.as_of || coreModel.sourceUpdatedAt || coreModel.generatedAt || null,
    tcy,
    price_usd: priceE8 !== null && priceE8 > 0n ? Number(priceE8) / 1e8 : null,
    value_usd: valueUsdE8 === null ? null : Number(valueUsdE8) / 1e8,
    supply_share_pct: (tcy / POL_TRACKER_TCY_TOTAL_SUPPLY) * 100,
    claim_module_tcy: claimModuleTcyE8 === null ? null : Number(claimModuleTcyE8) / 1e8,
    unclaimed_claimer_tcy: unclaimedClaimerTcyE8 === null ? null : Number(unclaimedClaimerTcyE8) / 1e8,
    pending_rune: pendingRuneE8 === null ? null : Number(pendingRuneE8) / 1e8,
    module_address: String(payload.tcy_claim_module?.address || POL_TRACKER_TCY_CLAIM_MODULE)
  };
}

async function loadCurrentProtocolOwnedTcy(options) {
  const loadModel = options.getThorNodeCoreSnapshot
    || (options.getReadModel ? null : getThorNodeCoreSnapshot);
  if (!loadModel) return null;
  try {
    return await loadModel();
  } catch {
    return null;
  }
}

export async function handlePolTracker(request, _url, options = {}) {
  const model = await (options.getReadModel || getPolTrackerReadModel)();
  if (!model) {
    return error('POL Tracker history is warming', 503, {
      'Cache-Control': 'no-store',
      'Retry-After': '300'
    });
  }

  const payload = model.payload || {};
  const [currentModel, coreModel] = await Promise.all([
    loadCurrentSystemIncomePol(options),
    loadCurrentProtocolOwnedTcy(options)
  ]);
  const systemIncomePol = currentSystemIncomePol(currentModel);
  const protocolOwnedTcy = currentProtocolOwnedTcy(coreModel);
  const freshness = sourceFreshness(payload, options);
  const stale = Boolean(model.stale || freshness.stale);
  const etag = createReadModelEtag({
    etag: model.etag,
    current: {
      etag: currentModel?.etag || null,
      stale: Boolean(currentModel?.stale),
      system_income_pol: systemIncomePol,
      protocol_owned_tcy: protocolOwnedTcy
    },
    stale
  });
  const headers = {
    'Cache-Control': stale
      ? 'public, max-age=60, stale-if-error=86400'
      : 'public, max-age=300, stale-while-revalidate=3600, stale-if-error=86400',
    ETag: etag,
    'Last-Modified': model.publishedAt || model.generatedAt,
    'X-Boone-Age': String(model.ageSeconds ?? 0),
    'X-Boone-Cache': stale ? 'stale' : 'hit'
  };
  if (etagMatches(request, etag)) return { status: 304, body: null, headers };

  return json({
    ...payload,
    current: {
      system_income_pol: systemIncomePol,
      protocol_owned_tcy: protocolOwnedTcy
    },
    target_end_date: freshness.targetDay,
    ...(freshness.coverage ? { coverage: freshness.coverage } : {}),
    stale,
    warnings: [...new Set([
      ...(Array.isArray(payload.warnings) ? payload.warnings : []),
      ...(freshness.sourceLagDays > 0 ? [
        `POL Tracker source is ${freshness.sourceLagDays} ${freshness.sourceLagDays === 1 ? 'day' : 'days'} behind expected target ${freshness.targetDay}`
      ] : []),
      ...(stale ? ['Serving the last successful POL Tracker read model'] : [])
    ])],
    read_model: {
      key: model.key,
      schema_version: model.schemaVersion,
      generated_at: model.generatedAt,
      source_updated_at: model.sourceUpdatedAt,
      fresh_until: model.freshUntil,
      published_at: model.publishedAt,
      stale
    }
  }, 200, headers);
}
