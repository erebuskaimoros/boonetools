import { config } from '../lib/config.js';
import { getReadModel } from './read-models.js';
import {
  POL_TRACKER_SCHEMA_VERSION,
  POL_TRACKER_START_DATE,
  POL_TRACKER_TCY_LAUNCH_HEIGHT,
  e8ToNumber
} from '../../../shared/pol-tracker/model.js';
import {
  loadLatestPolTrackerPools,
  loadPolTrackerStoredDays
} from './pol-tracker-store.js';

export const POL_TRACKER_MODEL_KEY = 'pol-tracker:v3';
export const POL_TRACKER_TTL_MS = 36 * 60 * 60 * 1000;
export { POL_TRACKER_SCHEMA_VERSION };

const DAY_MS = 24 * 60 * 60 * 1000;
const CORE_POOL_LANES = Object.freeze([
  'synth',
  'treasury',
  'reserve_pol',
  'system_income_pol'
]);
const PUBLIC_LANES = Object.freeze([
  ...CORE_POOL_LANES,
  'protocol_owned_tcy'
]);

function dateString(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : '';
}

function dayRange(startDate, endDate) {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return [];
  const days = [];
  for (let cursor = start; cursor <= end; cursor += DAY_MS) {
    days.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return days;
}

function resolveNow(value) {
  const resolved = typeof value === 'function' ? value() : value;
  const parsed = resolved instanceof Date ? resolved : new Date(resolved || Date.now());
  return Number.isFinite(parsed.getTime()) ? parsed : new Date();
}

export function lastCompletedUtcDay(now = new Date()) {
  const parsed = now instanceof Date ? now : new Date(now);
  const midnight = Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
  return new Date(midnight - DAY_MS).toISOString().slice(0, 10);
}

function publicLaneStatus(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(PUBLIC_LANES
    .filter((key) => value[key] && typeof value[key] === 'object')
    .map((key) => [key, value[key]]));
}

function publicLaneWarnings(status) {
  return [...new Set(Object.values(status)
    .map((lane) => String(lane?.warning || '').trim())
    .filter(Boolean))];
}

function publicRowComplete(row, status) {
  const required = Number(row.anchor_height) >= config.systemIncomePolActivationHeight
    ? CORE_POOL_LANES
    : CORE_POOL_LANES.filter((key) => key !== 'system_income_pol');
  if (!required.every((key) => status[key])) return Boolean(row.complete) && required.length < CORE_POOL_LANES.length;
  return required.every((key) => status[key].status === 'complete');
}

function publicDailyRow(row, day) {
  if (!row) {
    return {
      day,
      height: null,
      block_time: null,
      rune_price_usd: null,
      synth: { backing_usd: null, face_usd: null },
      treasury_lp: { total_usd: null },
      reserve_pol: { deployed_rune: null, deployed_usd: null },
      system_income_pol: { position_rune: null, position_usd: null },
      protocol_owned_tcy: {
        tcy: null,
        price_usd: null,
        value_usd: null,
        claim_module_tcy: null,
        claim_module_rune: null,
        added_tcy: null,
        payout_tcy: null,
        swap_fee_tcy: null,
        payout_rune: null,
        swap_fee_rune: null
      },
      complete: false,
      status: { state: 'missing' },
      warnings: ['No completed same-height observation is stored for this UTC day']
    };
  }
  const status = publicLaneStatus(row.lane_status);
  const anchorHeight = Number(row.anchor_height) || 0;
  const systemIncomePolActive = anchorHeight >= config.systemIncomePolActivationHeight;
  const tcyActive = anchorHeight >= POL_TRACKER_TCY_LAUNCH_HEIGHT;
  return {
    day,
    height: anchorHeight || null,
    block_time: row.anchor_block_time ? new Date(row.anchor_block_time).toISOString() : null,
    rune_price_usd: e8ToNumber(row.rune_price_usd_e8),
    synth: {
      backing_usd: e8ToNumber(row.synth_backing_usd_e8),
      face_usd: e8ToNumber(row.synth_face_usd_e8)
    },
    treasury_lp: {
      total_usd: e8ToNumber(row.treasury_total_usd_e8)
    },
    reserve_pol: {
      deployed_rune: e8ToNumber(row.reserve_pol_rune_e8),
      deployed_usd: e8ToNumber(row.reserve_pol_usd_e8)
    },
    system_income_pol: {
      position_rune: systemIncomePolActive ? e8ToNumber(row.system_income_pol_rune_e8) : 0,
      position_usd: systemIncomePolActive ? e8ToNumber(row.system_income_pol_usd_e8) : 0
    },
    protocol_owned_tcy: {
      tcy: tcyActive ? e8ToNumber(row.protocol_owned_tcy_e8) : 0,
      price_usd: tcyActive ? e8ToNumber(row.protocol_owned_tcy_price_usd_e8) : 0,
      value_usd: tcyActive ? e8ToNumber(row.protocol_owned_tcy_usd_e8) : 0,
      claim_module_tcy: tcyActive ? e8ToNumber(row.tcy_claim_module_tcy_e8) : 0,
      claim_module_rune: tcyActive ? e8ToNumber(row.tcy_claim_module_rune_e8) : 0,
      added_tcy: tcyActive ? e8ToNumber(row.tcy_added_tcy_e8) : 0,
      payout_tcy: tcyActive ? e8ToNumber(row.tcy_payout_tcy_e8) : 0,
      swap_fee_tcy: tcyActive ? e8ToNumber(row.tcy_swap_fee_tcy_e8) : 0,
      payout_rune: tcyActive ? e8ToNumber(row.tcy_payout_rune_e8) : 0,
      swap_fee_rune: tcyActive ? e8ToNumber(row.tcy_swap_fee_rune_e8) : 0
    },
    complete: publicRowComplete(row, status),
    status,
    warnings: publicLaneWarnings(status)
  };
}

function publicPoolRow(row, systemIncomePolActive) {
  return {
    day: dateString(row.day),
    asset: String(row.asset || ''),
    status: String(row.pool_status || ''),
    asset_price_usd: e8ToNumber(row.asset_price_usd_e8),
    synth_units: String(row.synth_units || '0'),
    synth_supply: e8ToNumber(row.synth_supply_e8),
    synth_backing_usd: e8ToNumber(row.synth_backing_usd_e8),
    synth_face_usd: e8ToNumber(row.synth_face_usd_e8),
    treasury_lp_units: String(row.treasury_lp_units || '0'),
    treasury_total_usd: e8ToNumber(row.treasury_total_usd_e8),
    reserve_pol_rune: e8ToNumber(row.reserve_pol_rune_e8),
    reserve_pol_usd: e8ToNumber(row.reserve_pol_usd_e8),
    system_income_pol_rune: systemIncomePolActive
      ? e8ToNumber(row.system_income_pol_rune_e8)
      : 0,
    system_income_pol_usd: systemIncomePolActive
      ? e8ToNumber(row.system_income_pol_usd_e8)
      : 0
  };
}

function unsignedInteger(value) {
  return /^\d+$/.test(String(value ?? '')) ? BigInt(value) : null;
}

// Derive these from the stored pool snapshot, never from a newer live price or
// the visible table (which filters out pools without protocol positions).
function latestMetrics(latest, storedDay, pools) {
  const metrics = {
    day: latest?.day || null,
    height: latest?.height || null,
    swap_pool_tvl_usd: null,
    tracked_share_pct: null,
    exogenous_usd: null
  };
  if (!latest || !pools.length || pools.length !== Number(storedDay?.pool_count)
    || new Set(pools.map((pool) => pool.asset)).size !== pools.length
    || pools.some((pool) => dateString(pool.day) !== latest.day)) return metrics;

  const runePrice = unsignedInteger(storedDay.rune_price_usd_e8);
  const totals = [
    latest.synth.backing_usd, latest.treasury_lp.total_usd,
    latest.reserve_pol.deployed_usd, latest.system_income_pol.position_usd
  ];
  let swapPoolTvl = 0n;
  let exogenous = 0n;
  let swapPoolsComplete = runePrice !== null && runePrice > 0n;
  let exogenousComplete = latest.complete;
  const systemIncomePolActive = latest.height >= config.systemIncomePolActivationHeight;
  for (const pool of pools) {
    const assetDepth = unsignedInteger(pool.balance_asset_e8);
    const assetPrice = unsignedInteger(pool.asset_price_usd_e8);
    const runeDepth = unsignedInteger(pool.balance_rune_e8);
    const poolUnits = unsignedInteger(pool.pool_units);
    const assetValue = (units) => {
      if (units === 0n) return 0n;
      if (units === null || !poolUnits || assetDepth === null || !assetPrice) return null;
      // LP queries truncate the redeemable asset amount before valuing it.
      return ((units * assetDepth / poolUnits) * assetPrice) / 100_000_000n;
    };
    if (pool.pool_status === 'Available') {
      if (assetDepth === null || runeDepth === null || !assetPrice || !runePrice) {
        swapPoolsComplete = false;
      } else {
        swapPoolTvl += (assetDepth * assetPrice + runeDepth * runePrice) / 100_000_000n;
      }
    }
    const synthUnits = unsignedInteger(pool.synth_units);
    const synthBacking = unsignedInteger(pool.synth_backing_usd_e8);
    const treasuryUnits = unsignedInteger(pool.treasury_lp_units);
    const assetLegs = [
      synthUnits === 0n ? 0n : synthBacking === null ? null : synthBacking / 2n,
      treasuryUnits === 0n ? 0n : unsignedInteger(pool.treasury_asset_usd_e8),
      assetValue(unsignedInteger(pool.reserve_pol_lp_units)),
      systemIncomePolActive ? assetValue(unsignedInteger(pool.system_income_pol_lp_units)) : 0n
    ];
    if (assetLegs.some((value) => value === null)) exogenousComplete = false;
    else exogenous += assetLegs.reduce((sum, value) => sum + value, 0n);
  }
  if (swapPoolsComplete) {
    metrics.swap_pool_tvl_usd = e8ToNumber(swapPoolTvl);
    if (swapPoolTvl > 0n && totals.every((value) => Number.isFinite(value) && value >= 0)) {
      metrics.tracked_share_pct = totals.reduce((sum, value) => sum + value, 0)
        / metrics.swap_pool_tvl_usd * 100;
    }
  }
  if (exogenousComplete) metrics.exogenous_usd = e8ToNumber(exogenous);
  return metrics;
}

export function buildPolTrackerPayload(rows = [], poolRows = [], options = {}) {
  const now = resolveNow(options.now);
  const startDate = options.startDate || config.polTrackerStartDate || POL_TRACKER_START_DATE;
  const endDate = options.endDate || lastCompletedUtcDay(now);
  const rowsByDay = new Map(rows.map((row) => [dateString(row.day), row]));
  const daily = dayRange(startDate, endDate).map((day) => publicDailyRow(rowsByDay.get(day), day));
  const observed = daily.filter((row) => row.height !== null);
  const completeDays = observed.filter((row) => row.complete).length;
  const partialDays = observed.length - completeDays;
  const missingDays = daily.length - observed.length;
  const latest = observed.at(-1) || null;
  const warnings = [...new Set(observed.flatMap((row) => row.warnings || []))];

  return {
    schema_version: POL_TRACKER_SCHEMA_VERSION,
    as_of: latest?.block_time || now.toISOString(),
    start_date: startDate,
    end_date: endDate,
    coverage: {
      expected_days: daily.length,
      observed_days: observed.length,
      complete_days: completeDays,
      partial_days: partialDays,
      missing_days: missingDays,
      first_day: observed[0]?.day || null,
      last_day: latest?.day || null
    },
    latest,
    latest_metrics: latestMetrics(latest, rowsByDay.get(latest?.day), poolRows),
    daily,
    latest_pools: poolRows.map((row) => publicPoolRow(
      row,
      Number(latest?.height) >= config.systemIncomePolActivationHeight
    )),
    warnings,
    methodology: {
      sampling: 'Latest finalized THORChain block at or before 23:59:59.999 UTC for each completed day.',
      pricing: 'Same-height THORNode TOR prices; all stored source amounts use 1e8 fixed-point units.',
      treasury: 'Combined same-height redeemable value of locked Treasury module LP positions.',
      synth: 'Synth-unit share of pool liquidity, valued as 2 × asset depth × synth_units / pool_units.',
      reserve_pol: 'Gross value of LP positions held at the legacy Reserve module. The daily total comes from runepool.pol.value; each latest-pool value applies THORNode\'s rounded safe share to the module LP units and same-height RUNE depth, doubles it, and reconciles to the total.',
      system_income_pol: 'Two-sided value of LP positions held by the pol_reserve module and funded from System Income, valued independently at the same daily anchor height.',
      protocol_owned_tcy: 'Surplus TCY held by the tcy_claim module in excess of outstanding tcy_claimers entitlements (/thorchain/tcy_protocol_owned), accumulated by claimingSwapRuneToTCY and valued at same-height THOR.TCY TOR price. Excludes Treasury TCY and user-staked TCY.',
      aggregation: 'The tooltip total is the arithmetic sum of synth backing, Treasury locked LP, legacy Reserve POL, System Income POL, and protocol-owned TCY (when observed).',
      swap_pool_share: 'Latest daily tracked pool liquidity (synth backing, Treasury LP, legacy Reserve POL, and System Income POL) divided by the combined asset and RUNE USD value of all Available external-asset swap pools at the same height. Protocol-owned TCY is excluded because it is held single-sided in tcy_claim rather than deployed in external swap pools.',
      exogenous: 'Latest daily external asset legs only: half of synth backing, Treasury asset redeem value, and redeemable external assets held by both POL modules, using same-height TOR prices. Native RUNE and TCY are excluded.'
    }
  };
}

export async function buildPolTrackerReadModel(client, options = {}) {
  const startDate = options.startDate || config.polTrackerStartDate || POL_TRACKER_START_DATE;
  const now = resolveNow(options.now);
  const endDate = options.endDate || lastCompletedUtcDay(now);
  const [rows, pools] = await Promise.all([
    (options.loadDays || loadPolTrackerStoredDays)(client, startDate, endDate),
    (options.loadPools || loadLatestPolTrackerPools)(client)
  ]);
  const payload = buildPolTrackerPayload(rows, pools, { ...options, now, startDate, endDate });
  return {
    payload,
    generatedAt: now.toISOString(),
    sourceUpdatedAt: payload.latest?.block_time || null,
    metadata: { coverage: payload.coverage },
    stats: { ...payload.coverage, latest_pools: payload.latest_pools.length }
  };
}

export async function getPolTrackerReadModel(options = {}) {
  return getReadModel(POL_TRACKER_MODEL_KEY, { ...options, allowStale: options.allowStale !== false });
}
