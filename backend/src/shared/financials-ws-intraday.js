import { integerAmount } from '../../../shared/financials/model.js';
import { getReadModel } from './read-models.js';

const NS_PER_SECOND = 1_000_000_000n;
const NS_PER_MS = 1_000_000n;
const DAY_SECONDS = 86_400;
const HOUR_SECONDS = 3600;
const DEFAULT_MAX_AGE_MS = 15 * 60_000;

function resolvedNowMs(now) {
  const value = typeof now === 'function' ? now() : now;
  return Number.isFinite(Number(value)) ? Number(value) : Date.now();
}

export function formatE8Decimal(e8) {
  const value = typeof e8 === 'bigint' ? e8 : BigInt(String(e8));
  if (value <= 0n) return null;
  const whole = value / 100_000_000n;
  const frac = (value % 100_000_000n).toString().padStart(8, '0');
  return `${whole}.${frac}`;
}

export async function readThorNodeCoreRunePriceE8(client, { now = Date.now, maxAgeMs = DEFAULT_MAX_AGE_MS,
  readModel = getReadModel } = {}) {
  if (typeof client?.query !== 'function' && readModel === getReadModel) return null;
  try {
    const model = await readModel('thornode-core:v1', { client });
    const payload = model?.payload;
    const priceE8 = integerAmount(payload?.network?.rune_price_in_tor);
    if (priceE8 === null || BigInt(priceE8) <= 0n) return null;
    const fetchedAtMs = Date.parse(payload?.field_meta?.network?.fetched_at || model?.generatedAt || '');
    const nowMs = resolvedNowMs(now);
    if (!Number.isFinite(fetchedAtMs) || nowMs - fetchedAtMs > maxAgeMs || fetchedAtMs > nowMs + 60_000) return null;
    return BigInt(priceE8);
  } catch {
    return null;
  }
}

/**
 * Common finalized WS head across BOTH pool_analysis_swap_blocks and
 * financials_reward_blocks. Fails closed (returns null) if either ledger is
 * empty or lags wall clock beyond maxAgeMs.
 */
export async function readFinancialsWsHead(client, { now = Date.now, maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  if (typeof client?.query !== 'function') return null;
  const nowMs = resolvedNowMs(now);
  try {
    const { rows } = await client.query(
      `select
         (select max(block_time_ns)::text from pool_analysis_swap_blocks where complete) as swap_head_ns,
         (select extract(epoch from max(block_time))::double precision
          from financials_reward_blocks where rewards_observed) as reward_head_s`
    );
    const row = rows[0];
    if (!row?.swap_head_ns || !/^\d+$/.test(String(row.swap_head_ns))) return null;
    const rewardHeadSec = Number(row.reward_head_s);
    if (!Number.isFinite(rewardHeadSec) || rewardHeadSec <= 0) return null;
    const swapHeadMs = Number(BigInt(row.swap_head_ns) / NS_PER_MS);
    const rewardHeadMs = Math.floor(rewardHeadSec * 1000);
    if (!Number.isFinite(swapHeadMs) || swapHeadMs <= 0) return null;
    const headMs = Math.min(swapHeadMs, rewardHeadMs);
    if (nowMs - headMs > maxAgeMs) return null;
    const headSec = Math.floor(headMs / 1000);
    const through5m = Math.floor(Math.min(headSec, Math.floor(nowMs / 1000)) / 300) * 300;
    return { headMs, headSec, through5m };
  } catch {
    return null;
  }
}

/**
 * Exact 0-e8 parity WS swap & earnings interval over half-open [from, to)
 * (Unix seconds). Strictly proves contiguous complete block coverage across
 * BOTH pool_analysis_swap_blocks and financials_reward_blocks on the identical
 * height span [prev_height + 1 .. next_height - 1], and fails closed (null)
 * on any missing boundary, block gap, incomplete swap/reward row, or missing price.
 *
 * Protocol parity rule (verified live + ThorNode swap_current.go:461-475):
 *   liquidityFees = SUM(non-derived swap.liquidity_fee_in_rune, incl. THOR.TCY & THOR.RUJI)
 *   earnings      = SUM(all rewards event attrs) + SUM(THOR.TCY swap.liquidity_fee_in_rune)
 *   blockRewards  = earnings - liquidityFees  (negative when rev_share > block emission)
 */
export async function readFinancialsWsWindow(client, { from, to, now = Date.now, maxAgeMs = DEFAULT_MAX_AGE_MS,
  readCorePrice = null } = {}) {
  if (typeof client?.query !== 'function' || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from) {
    return null;
  }
  const fromNs = (BigInt(from) * NS_PER_SECOND).toString();
  const toNs = (BigInt(to) * NS_PER_SECOND).toString();
  let row;
  try {
    const { rows } = await client.query(
      `with bounds as (
         select
           (select height from pool_analysis_swap_blocks where block_time_ns < $1::bigint order by height desc limit 1) as prev_height,
           (select height from pool_analysis_swap_blocks where block_time_ns >= $2::bigint order by height asc limit 1) as next_height
       ), swap_blocks as (
         select
           count(*)::int as observed_blocks,
           min(height)::text as first_height,
           max(height)::text as last_height,
           count(*) filter (where not complete)::int as incomplete_blocks,
           count(*) filter (where swap_event_count > 0 and (rune_price_usd_e8 is null or rune_price_usd_e8 <= 0))::int as unpriced_swap_blocks,
           (array_agg(rune_price_usd_e8::text order by height desc)
             filter (where rune_price_usd_e8 is not null and rune_price_usd_e8 > 0))[1] as closing_price_e8
         from pool_analysis_swap_blocks
         where block_time_ns >= $1::bigint and block_time_ns < $2::bigint
       ), swap_pools as (
         select
           coalesce(sum(volume_rune_e8), 0)::text as total_volume_e8,
           coalesce(sum(volume_usd_e2), 0)::text as total_volume_usd_e2,
           coalesce(sum(swap_count), 0)::text as total_count,
           coalesce(sum(fees_rune_e8), 0)::text as liquidity_fees_e8,
           coalesce(sum(fees_rune_e8) filter (where asset = 'THOR.TCY'), 0)::text as thor_tcy_fees_e8,
           count(*) filter (where volume_usd_e2 is null)::int as null_usd_rows
         from pool_analysis_swap_block_pools
         where block_time_ns >= $1::bigint and block_time_ns < $2::bigint
       ), reward_blocks as (
         select
           count(*)::int as observed_blocks,
           count(*) filter (where not rewards_observed or bond_reward_e8 is null or all_rewards_e8 is null)::int as incomplete_rewards,
           coalesce(sum(bond_reward_e8), 0)::text as bond_reward_e8,
           coalesce(sum(all_rewards_e8), 0)::text as all_rewards_e8,
           coalesce(sum(dev_fund_reward_e8), 0)::text as dev_fund_reward_e8,
           coalesce(sum(income_burn_e8), 0)::text as income_burn_e8,
           coalesce(sum(tcy_stake_reward_e8), 0)::text as tcy_stake_reward_e8,
           coalesce(sum(marketing_fund_reward_e8), 0)::text as marketing_fund_reward_e8,
           coalesce(sum(pol_reserve_reward_e8), 0)::text as pol_reserve_reward_e8
         from financials_reward_blocks, bounds
         where bounds.prev_height is not null and bounds.next_height is not null
           and height > bounds.prev_height and height < bounds.next_height
       ), fallback_price as (
         select rune_price_usd_e8::text as price_e8
         from pool_analysis_swap_blocks
         where block_time_ns < $2::bigint and rune_price_usd_e8 is not null and rune_price_usd_e8 > 0
         order by height desc limit 1
       )
       select
         bounds.prev_height::text as prev_height,
         bounds.next_height::text as next_height,
         swap_blocks.observed_blocks as swap_observed_blocks,
         swap_blocks.first_height as swap_first_height,
         swap_blocks.last_height as swap_last_height,
         swap_blocks.incomplete_blocks as swap_incomplete_blocks,
         swap_blocks.unpriced_swap_blocks as swap_unpriced_blocks,
         coalesce(swap_blocks.closing_price_e8, fallback_price.price_e8) as closing_price_e8,
         swap_pools.total_volume_e8,
         swap_pools.total_volume_usd_e2,
         swap_pools.total_count,
         swap_pools.liquidity_fees_e8,
         swap_pools.thor_tcy_fees_e8,
         swap_pools.null_usd_rows,
         reward_blocks.observed_blocks as reward_observed_blocks,
         reward_blocks.incomplete_rewards as reward_incomplete_blocks,
         reward_blocks.bond_reward_e8,
         reward_blocks.all_rewards_e8,
         reward_blocks.dev_fund_reward_e8,
         reward_blocks.income_burn_e8,
         reward_blocks.tcy_stake_reward_e8,
         reward_blocks.marketing_fund_reward_e8,
         reward_blocks.pol_reserve_reward_e8
       from bounds
       cross join swap_blocks
       cross join swap_pools
       cross join reward_blocks
       left join fallback_price on true`,
      [fromNs, toNs]
    );
    row = rows[0];
  } catch {
    return null;
  }
  if (!row || row.prev_height == null || row.next_height == null) return null;
  const prevHeight = Number(row.prev_height);
  const nextHeight = Number(row.next_height);
  if (!Number.isSafeInteger(prevHeight) || !Number.isSafeInteger(nextHeight) || nextHeight <= prevHeight) return null;
  const expectedBlocks = nextHeight - prevHeight - 1;
  const swapObserved = Number(row.swap_observed_blocks);
  const rewardObserved = Number(row.reward_observed_blocks);
  if (swapObserved !== expectedBlocks || rewardObserved !== expectedBlocks) return null;
  if (Number(row.swap_incomplete_blocks) !== 0 || Number(row.swap_unpriced_blocks) !== 0
    || Number(row.null_usd_rows) !== 0 || Number(row.reward_incomplete_blocks) !== 0) {
    return null;
  }
  if (expectedBlocks > 0) {
    if (Number(row.swap_first_height) !== prevHeight + 1 || Number(row.swap_last_height) !== nextHeight - 1) {
      return null;
    }
  }
  let priceE8 = row.closing_price_e8 && /^\d+$/.test(String(row.closing_price_e8)) && BigInt(row.closing_price_e8) > 0n
    ? BigInt(row.closing_price_e8) : null;
  if (priceE8 === null && typeof readCorePrice === 'function') {
    priceE8 = await readCorePrice({ now, maxAgeMs });
  }
  const runePriceUSD = priceE8 !== null ? formatE8Decimal(priceE8) : null;
  if (!runePriceUSD) return null;

  const totalVolumeE8 = BigInt(row.total_volume_e8);
  const totalVolumeUsdE2 = BigInt(row.total_volume_usd_e2);
  const totalCount = BigInt(row.total_count);
  const liquidityFeesE8 = BigInt(row.liquidity_fees_e8);
  const thorTcyFeesE8 = BigInt(row.thor_tcy_fees_e8);
  const bondRewardE8 = BigInt(row.bond_reward_e8);
  const allRewardsE8 = BigInt(row.all_rewards_e8);
  const earningsE8 = allRewardsE8 + thorTcyFeesE8;
  const blockRewardsE8 = earningsE8 - liquidityFeesE8;
  const liquidityEarningsE8 = earningsE8 - bondRewardE8;

  const splitPool = (pool, amountStr) => {
    const amt = BigInt(amountStr || '0').toString();
    return { pool, rewards: amt, earnings: amt, totalLiquidityFeesRune: '0' };
  };

  return {
    from,
    to,
    expectedBlocks,
    source: 'ws-block-ledger',
    swaps: {
      startTime: String(from),
      endTime: String(to),
      totalVolume: totalVolumeE8.toString(),
      totalVolumeUSD: totalVolumeUsdE2.toString(),
      totalCount: totalCount.toString()
    },
    earnings: {
      startTime: String(from),
      endTime: String(to),
      earnings: earningsE8.toString(),
      bondingEarnings: bondRewardE8.toString(),
      liquidityFees: liquidityFeesE8.toString(),
      blockRewards: blockRewardsE8.toString(),
      liquidityEarnings: liquidityEarningsE8.toString(),
      runePriceUSD,
      pools: [
        splitPool('dev_fund_reward', row.dev_fund_reward_e8),
        splitPool('income_burn', row.income_burn_e8),
        splitPool('tcy_stake_reward', row.tcy_stake_reward_e8),
        splitPool('marketing_fund_reward', row.marketing_fund_reward_e8),
        splitPool('pol_reserve_reward', row.pol_reserve_reward_e8)
      ]
    }
  };
}

/**
 * Live today [dayStart, through) snapshot from WS block ledgers for Financials
 * daily service. Returns null on stale head or any gap so caller falls back to Midgard.
 */
export async function readFinancialsWsLiveDay(client, { dayStart, now = Date.now,
  maxAgeMs = DEFAULT_MAX_AGE_MS, readModel = getReadModel } = {}) {
  const head = await readFinancialsWsHead(client, { now, maxAgeMs });
  if (!head) return null;
  const through = Math.min(dayStart + DAY_SECONDS, head.through5m);
  if (through < dayStart) return null;
  if (through === dayStart) {
    return { from: dayStart, through: dayStart, headSec: head.headSec, swaps: null, earnings: null, source: 'ws-block-ledger' };
  }
  const win = await readFinancialsWsWindow(client, {
    from: dayStart,
    to: through,
    now,
    maxAgeMs,
    readCorePrice: () => readThorNodeCoreRunePriceE8(client, { now, maxAgeMs, readModel })
  });
  if (!win) return null;
  return {
    from: dayStart,
    through,
    headSec: head.headSec,
    swaps: win.swaps,
    earnings: win.earnings,
    source: 'ws-block-ledger'
  };
}

/**
 * Live current hour + any missing recent completed hours from WS block ledgers
 * for Financials hourly service. Fails closed to Midgard when head is stale or
 * current partial hour cannot be proven gap-free.
 */
export async function readFinancialsWsHourly(client, { current, missingHours = [], now = Date.now,
  maxAgeMs = DEFAULT_MAX_AGE_MS, readModel = getReadModel } = {}) {
  const head = await readFinancialsWsHead(client, { now, maxAgeMs });
  if (!head) return null;
  const through = Math.min(current + HOUR_SECONDS, head.through5m);
  if (through < current) return null;
  const readCorePrice = () => readThorNodeCoreRunePriceE8(client, { now, maxAgeMs, readModel });
  let live = null;
  if (through > current) {
    const win = await readFinancialsWsWindow(client, { from: current, to: through, now, maxAgeMs, readCorePrice });
    if (!win) return null;
    live = { from: current, through, swaps: win.swaps, earnings: win.earnings };
  }
  const hours = {};
  for (const start of missingHours) {
    if (!Number.isSafeInteger(start) || start >= current || start + HOUR_SECONDS > head.headSec) continue;
    const win = await readFinancialsWsWindow(client, {
      from: start, to: start + HOUR_SECONDS, now, maxAgeMs, readCorePrice
    });
    if (!win) continue;
    const { pools, ...compactEarnings } = win.earnings;
    hours[start] = { swaps: win.swaps, earnings: compactEarnings };
  }
  return { headSec: head.headSec, through, live, hours, source: 'ws-block-ledger' };
}
