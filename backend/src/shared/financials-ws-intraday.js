import { integerAmount } from '../../../shared/financials/model.js';
import { FINANCIAL_REVSHARE_FIRST_HEIGHT } from './financials-reward-source.js';
import { getReadModel } from './read-models.js';

const NS_PER_SECOND = 1_000_000_000n;
const NS_PER_MS = 1_000_000n;
const DAY_SECONDS = 86_400;
const HOUR_SECONDS = 3600;
const DEFAULT_MAX_AGE_MS = 15 * 60_000;
const EMISSIONS_METHOD = 'historical-reserve-formula-v1';

function resolvedNowMs(now) {
  const value = typeof now === 'function' ? now() : now;
  return Number.isFinite(Number(value)) ? Number(value) : Date.now();
}

function positiveHeight(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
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
 * Common finalized WS head across pool_analysis_swap_blocks,
 * financials_reward_blocks, AND system_income_pol_blocks. Returns candidate
 * heights alongside `through5m` (kept strictly for Midgard fallback). Fails
 * closed (returns null) if any required ledger is empty or lags wall clock
 * beyond maxAgeMs.
 */
export async function readFinancialsWsHead(client, { now = Date.now, maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  if (typeof client?.query !== 'function') return null;
  const nowMs = resolvedNowMs(now);
  try {
    const { rows } = await client.query(
      `select
         swap_head.height::text as swap_head_height,
         swap_head.block_time_ns::text as swap_head_ns,
         reward_head.height::text as reward_head_height,
         extract(epoch from reward_head.block_time)::double precision as reward_head_s,
         pol_head.height::text as pol_head_height,
         extract(epoch from pol_head.block_time)::double precision as pol_head_s
       from (
         select height, block_time_ns from pool_analysis_swap_blocks
         where complete order by height desc limit 1
       ) swap_head
       cross join (
         select height, block_time from financials_reward_blocks
         where rewards_observed order by height desc limit 1
       ) reward_head
       cross join (
         select height, block_time from system_income_pol_blocks
         order by height desc limit 1
       ) pol_head`
    );
    const row = rows[0];
    const swapHeadHeight = positiveHeight(row?.swap_head_height);
    const rewardHeadHeight = positiveHeight(row?.reward_head_height);
    const polHeadHeight = positiveHeight(row?.pol_head_height);
    if (swapHeadHeight === null || rewardHeadHeight === null || polHeadHeight === null) return null;
    if (!row?.swap_head_ns || !/^\d+$/.test(String(row.swap_head_ns))) return null;
    const rewardHeadSec = Number(row.reward_head_s);
    const polHeadSec = Number(row.pol_head_s);
    if (!Number.isFinite(rewardHeadSec) || rewardHeadSec <= 0
      || !Number.isFinite(polHeadSec) || polHeadSec <= 0) return null;
    const swapHeadMs = Number(BigInt(row.swap_head_ns) / NS_PER_MS);
    const rewardHeadMs = Math.floor(rewardHeadSec * 1000);
    const polHeadMs = Math.floor(polHeadSec * 1000);
    if (!Number.isFinite(swapHeadMs) || swapHeadMs <= 0) return null;
    const headMs = Math.min(swapHeadMs, rewardHeadMs, polHeadMs);
    if (nowMs - headMs > maxAgeMs) return null;
    const headSec = Math.floor(headMs / 1000);
    const through5m = Math.floor(Math.min(headSec, Math.floor(nowMs / 1000)) / 300) * 300;
    const candidateHeight = Math.min(swapHeadHeight, rewardHeadHeight, polHeadHeight);
    return {
      headMs,
      headSec,
      through5m,
      candidateHeight,
      swapHeadHeight,
      rewardHeadHeight,
      polHeadHeight
    };
  } catch {
    return null;
  }
}

/**
 * Atomic single-snapshot WS live span proof over inclusive height throughHeight
 * (bounded below by exclusive timestamp `from`, and optionally above by
 * exclusive timestamp `to`). Executes in ONE PostgreSQL MVCC snapshot proving:
 * - Matching lower boundary `prev_height` (< from) across pool_analysis_swap_blocks,
 *   financials_reward_blocks, AND system_income_pol_blocks.
 * - Inclusive upper height & exclusive timestamp bounds, including edge cases:
 *   (a) head still in preceding bucket (throughHeight === prev_height -> proven empty)
 *   (b) first block of a UTC hour/day (throughHeight === prev_height + 1)
 *   (c) tip already at/past `to` (bucket closed -> clamps cleanly to next_height - 1).
 * - Contiguous first/last/count and completeness across all three ledgers,
 *   price coverage, and matching reward accounting / verified emissions prefix.
 */
export async function readFinancialsWsLiveSpan(client, {
  from,
  throughHeight = null,
  to = null,
  now = Date.now,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  readCorePrice = null
} = {}) {
  if (typeof client?.query !== 'function' || !Number.isSafeInteger(from) || from <= 0) return null;
  if (to !== null && (!Number.isSafeInteger(to) || to <= from)) return null;
  const requestedHeight = throughHeight === null || throughHeight === undefined ? null : positiveHeight(throughHeight);
  if (throughHeight !== null && throughHeight !== undefined && requestedHeight === null) return null;

  const fromNs = (BigInt(from) * NS_PER_SECOND).toString();
  const toNs = to !== null ? (BigInt(to) * NS_PER_SECOND).toString() : null;
  const nowMs = resolvedNowMs(now);

  let row;
  try {
    const { rows } = await client.query(
      `with tip_target as (
         select coalesce(
           $3::bigint,
           least(
             (select height from pool_analysis_swap_blocks where complete order by height desc limit 1),
             (select height from financials_reward_blocks where rewards_observed order by height desc limit 1),
             (select height from system_income_pol_blocks order by height desc limit 1)
           )
         ) as target_height
       ), tip_swap as (
         select s.height, s.block_time_ns, s.complete
         from pool_analysis_swap_blocks s, tip_target t
         where t.target_height is not null and s.height = t.target_height
       ), tip_reward as (
         select r.height, r.block_time, r.rewards_observed
         from financials_reward_blocks r, tip_target t
         where t.target_height is not null and r.height = t.target_height
       ), tip_pol as (
         select p.height, p.block_time
         from system_income_pol_blocks p, tip_target t
         where t.target_height is not null and p.height = t.target_height
       ), bounds as (
         select
           (select height from pool_analysis_swap_blocks where block_time_ns < $1::bigint order by height desc limit 1) as prev_swap_height,
           (select height from financials_reward_blocks where block_time < to_timestamp($2::bigint) order by height desc limit 1) as prev_reward_height,
           (select height from system_income_pol_blocks where block_time < to_timestamp($2::bigint) order by height desc limit 1) as prev_pol_height,
           case when $4::bigint is not null
             then (select height from pool_analysis_swap_blocks where block_time_ns >= $4::bigint order by height asc limit 1)
           end as next_swap_height,
           case when $5::bigint is not null
             then (select height from financials_reward_blocks where block_time >= to_timestamp($5::bigint) order by height asc limit 1)
           end as next_reward_height,
           case when $5::bigint is not null
             then (select height from system_income_pol_blocks where block_time >= to_timestamp($5::bigint) order by height asc limit 1)
           end as next_pol_height
       ), resolved as (
         select
           tip_target.target_height,
           bounds.prev_swap_height,
           bounds.prev_reward_height,
           bounds.prev_pol_height,
           bounds.next_swap_height,
           bounds.next_reward_height,
           bounds.next_pol_height,
           tip_swap.height as tip_swap_height,
           tip_swap.block_time_ns as tip_swap_time_ns,
           tip_swap.complete as tip_swap_complete,
           (tip_swap.block_time_ns < $1::bigint) as tip_swap_before_from,
           ($4::bigint is not null and tip_swap.block_time_ns >= $4::bigint) as tip_swap_at_or_after_to,
           tip_reward.height as tip_reward_height,
           tip_reward.rewards_observed as tip_reward_observed,
           (tip_reward.block_time < to_timestamp($2::bigint)) as tip_reward_before_from,
           ($5::bigint is not null and tip_reward.block_time >= to_timestamp($5::bigint)) as tip_reward_at_or_after_to,
           tip_pol.height as tip_pol_height,
           (tip_pol.block_time < to_timestamp($2::bigint)) as tip_pol_before_from,
           ($5::bigint is not null and tip_pol.block_time >= to_timestamp($5::bigint)) as tip_pol_at_or_after_to,
           case
             when $4::bigint is not null and tip_swap.block_time_ns >= $4::bigint
               then case
                 when bounds.next_swap_height is not null
                   and bounds.next_swap_height = bounds.next_reward_height
                   and bounds.next_swap_height = bounds.next_pol_height
                   then bounds.next_swap_height - 1
                 else null
               end
             else tip_target.target_height
           end as effective_through_height
         from tip_target
         cross join bounds
         left join tip_swap on true
         left join tip_reward on true
         left join tip_pol on true
       ), swap_blocks as (
         select
           count(*)::int as observed_blocks,
           min(height)::text as first_height,
           max(height)::text as last_height,
           max(block_time_ns)::text as last_block_time_ns,
           count(*) filter (where not complete)::int as incomplete_blocks,
           count(*) filter (where block_time_ns < $1::bigint or ($4::bigint is not null and block_time_ns >= $4::bigint))::int as out_of_bounds_blocks,
           count(*) filter (where swap_event_count > 0 and (rune_price_usd_e8 is null or rune_price_usd_e8 <= 0))::int as unpriced_swap_blocks,
           (array_agg(rune_price_usd_e8::text order by height desc)
             filter (where rune_price_usd_e8 is not null and rune_price_usd_e8 > 0))[1] as closing_price_e8
         from pool_analysis_swap_blocks, resolved
         where resolved.prev_swap_height is not null
           and resolved.effective_through_height is not null
           and height > resolved.prev_swap_height
           and height <= resolved.effective_through_height
       ), swap_pools as (
         select
           coalesce(sum(volume_rune_e8), 0)::text as total_volume_e8,
           coalesce(sum(volume_usd_e2), 0)::text as total_volume_usd_e2,
           coalesce(sum(swap_count), 0)::text as total_count,
           coalesce(sum(fees_rune_e8), 0)::text as liquidity_fees_e8,
           coalesce(sum(fees_rune_e8) filter (where asset = 'THOR.TCY'), 0)::text as thor_tcy_fees_e8,
           count(*) filter (where volume_usd_e2 is null)::int as null_usd_rows
         from pool_analysis_swap_block_pools, resolved
         where resolved.prev_swap_height is not null
           and resolved.effective_through_height is not null
           and height > resolved.prev_swap_height
           and height <= resolved.effective_through_height
       ), reward_blocks as (
         select
           count(*)::int as observed_blocks,
           min(height)::text as first_height,
           max(height)::text as last_height,
           count(*) filter (where not rewards_observed or bond_reward_e8 is null or all_rewards_e8 is null)::int as incomplete_rewards,
           count(*) filter (where block_time < to_timestamp($2::bigint) or ($5::bigint is not null and block_time >= to_timestamp($5::bigint)))::int as out_of_bounds_blocks,
           coalesce(sum(bond_reward_e8), 0)::text as bond_reward_e8,
           coalesce(sum(all_rewards_e8), 0)::text as all_rewards_e8,
           coalesce(sum(dev_fund_reward_e8), 0)::text as dev_fund_reward_e8,
           coalesce(sum(income_burn_e8), 0)::text as income_burn_e8,
           coalesce(sum(tcy_stake_reward_e8), 0)::text as tcy_stake_reward_e8,
           coalesce(sum(marketing_fund_reward_e8), 0)::text as marketing_fund_reward_e8,
           coalesce(sum(pol_reserve_reward_e8), 0)::text as pol_reserve_reward_e8,
           coalesce(sum(revshare_e8) filter (where height >= $6::bigint), 0)::text as revshare_e8,
           count(*) filter (where height >= $6::bigint)::int as revshare_observed_blocks,
           min(height) filter (where height >= $6::bigint)::text as revshare_first_height,
           max(height) filter (where height >= $6::bigint)::text as revshare_last_height,
           count(*) filter (where reserve_emissions_e8 is not null and emissions_method = $7::text)::int as emissions_observed_blocks,
           coalesce(sum(reserve_emissions_e8) filter (where reserve_emissions_e8 is not null and emissions_method = $7::text), 0)::text as reserve_emissions_e8,
           min(height) filter (where reserve_emissions_e8 is null or emissions_method is distinct from $7::text)::text as first_missing_emissions_height
         from financials_reward_blocks, resolved
         where resolved.prev_swap_height is not null
           and resolved.effective_through_height is not null
           and height > resolved.prev_swap_height
           and height <= resolved.effective_through_height
       ), pol_blocks as (
         select
           count(*)::int as observed_blocks,
           min(height)::text as first_height,
           max(height)::text as last_height,
           count(*) filter (where block_time < to_timestamp($2::bigint) or ($5::bigint is not null and block_time >= to_timestamp($5::bigint)))::int as out_of_bounds_blocks
         from system_income_pol_blocks, resolved
         where resolved.prev_swap_height is not null
           and resolved.effective_through_height is not null
           and height > resolved.prev_swap_height
           and height <= resolved.effective_through_height
       ), fallback_price as (
         select rune_price_usd_e8::text as price_e8
         from pool_analysis_swap_blocks, resolved
         where resolved.effective_through_height is not null
           and height <= resolved.effective_through_height
           and rune_price_usd_e8 is not null and rune_price_usd_e8 > 0
         order by height desc limit 1
       ), prior_emissions as (
         select height::text as last_verified_height
         from financials_reward_blocks, resolved
         where resolved.prev_swap_height is not null
           and height <= resolved.prev_swap_height
           and reserve_emissions_e8 is not null
           and emissions_method = $7::text
         order by height desc limit 1
       )
       select
         resolved.target_height::text as target_height,
         resolved.effective_through_height::text as effective_through_height,
         resolved.prev_swap_height::text as prev_swap_height,
         resolved.prev_reward_height::text as prev_reward_height,
         resolved.prev_pol_height::text as prev_pol_height,
         resolved.next_swap_height::text as next_swap_height,
         resolved.next_reward_height::text as next_reward_height,
         resolved.next_pol_height::text as next_pol_height,
         resolved.tip_swap_height::text as tip_swap_height,
         resolved.tip_swap_time_ns::text as tip_swap_time_ns,
         resolved.tip_swap_complete,
         resolved.tip_swap_before_from,
         resolved.tip_swap_at_or_after_to,
         resolved.tip_reward_height::text as tip_reward_height,
         resolved.tip_reward_observed,
         resolved.tip_reward_before_from,
         resolved.tip_reward_at_or_after_to,
         resolved.tip_pol_height::text as tip_pol_height,
         resolved.tip_pol_before_from,
         resolved.tip_pol_at_or_after_to,
         swap_blocks.observed_blocks as swap_observed_blocks,
         swap_blocks.first_height as swap_first_height,
         swap_blocks.last_height as swap_last_height,
         swap_blocks.last_block_time_ns as swap_last_block_time_ns,
         swap_blocks.incomplete_blocks as swap_incomplete_blocks,
         swap_blocks.out_of_bounds_blocks as swap_out_of_bounds_blocks,
         swap_blocks.unpriced_swap_blocks as swap_unpriced_blocks,
         coalesce(swap_blocks.closing_price_e8, fallback_price.price_e8) as closing_price_e8,
         swap_pools.total_volume_e8,
         swap_pools.total_volume_usd_e2,
         swap_pools.total_count,
         swap_pools.liquidity_fees_e8,
         swap_pools.thor_tcy_fees_e8,
         swap_pools.null_usd_rows,
         reward_blocks.observed_blocks as reward_observed_blocks,
         reward_blocks.first_height as reward_first_height,
         reward_blocks.last_height as reward_last_height,
         reward_blocks.incomplete_rewards as reward_incomplete_blocks,
         reward_blocks.out_of_bounds_blocks as reward_out_of_bounds_blocks,
         reward_blocks.bond_reward_e8,
         reward_blocks.all_rewards_e8,
         reward_blocks.dev_fund_reward_e8,
         reward_blocks.income_burn_e8,
         reward_blocks.tcy_stake_reward_e8,
         reward_blocks.marketing_fund_reward_e8,
         reward_blocks.pol_reserve_reward_e8,
         reward_blocks.revshare_e8,
         reward_blocks.revshare_observed_blocks,
         reward_blocks.revshare_first_height,
         reward_blocks.revshare_last_height,
         reward_blocks.emissions_observed_blocks,
         reward_blocks.reserve_emissions_e8,
         reward_blocks.first_missing_emissions_height,
         pol_blocks.observed_blocks as pol_observed_blocks,
         pol_blocks.first_height as pol_first_height,
         pol_blocks.last_height as pol_last_height,
         pol_blocks.out_of_bounds_blocks as pol_out_of_bounds_blocks,
         prior_emissions.last_verified_height as prior_emissions_height
       from resolved
       cross join swap_blocks
       cross join swap_pools
       cross join reward_blocks
       cross join pol_blocks
       left join fallback_price on true
       left join prior_emissions on true`,
      [fromNs, from, requestedHeight, toNs, to, FINANCIAL_REVSHARE_FIRST_HEIGHT, EMISSIONS_METHOD]
    );
    row = rows[0];
  } catch {
    return null;
  }

  if (!row) return null;
  const targetHeight = positiveHeight(row.target_height);
  const tipSwapHeight = positiveHeight(row.tip_swap_height);
  const tipRewardHeight = positiveHeight(row.tip_reward_height);
  const tipPolHeight = positiveHeight(row.tip_pol_height);
  if (targetHeight === null || tipSwapHeight !== targetHeight
    || tipRewardHeight !== targetHeight || tipPolHeight !== targetHeight) {
    return null;
  }
  if (row.tip_swap_complete !== true || row.tip_reward_observed !== true) return null;
  if (!row.tip_swap_time_ns || !/^\d+$/.test(String(row.tip_swap_time_ns))) return null;

  const tipMs = Number(BigInt(row.tip_swap_time_ns) / NS_PER_MS);
  if (!Number.isFinite(tipMs) || tipMs <= 0) return null;
  const bucketClosed = Boolean(row.tip_swap_at_or_after_to);
  if (to !== null) {
    if (Boolean(row.tip_reward_at_or_after_to) !== bucketClosed
      || Boolean(row.tip_pol_at_or_after_to) !== bucketClosed) {
      return null;
    }
  }
  if (!bucketClosed && nowMs - tipMs > maxAgeMs) return null;

  // Lower boundary (< from) must match across all three ledgers.
  const prevSwap = positiveHeight(row.prev_swap_height);
  const prevReward = positiveHeight(row.prev_reward_height);
  const prevPol = positiveHeight(row.prev_pol_height);
  if (prevSwap === null || prevReward === null || prevPol === null
    || prevSwap !== prevReward || prevSwap !== prevPol) {
    return null;
  }
  const prevHeight = prevSwap;

  // Upper boundary if bucket closed (>= to) must match across all three ledgers.
  const effectiveThroughHeight = positiveHeight(row.effective_through_height);
  if (effectiveThroughHeight === null) return null;
  if (bucketClosed) {
    const nextSwap = positiveHeight(row.next_swap_height);
    const nextReward = positiveHeight(row.next_reward_height);
    const nextPol = positiveHeight(row.next_pol_height);
    if (nextSwap === null || nextReward === null || nextPol === null
      || nextSwap !== nextReward || nextSwap !== nextPol
      || effectiveThroughHeight !== nextSwap - 1) {
      return null;
    }
  }

  const priorEmissionsHeight = positiveHeight(row.prior_emissions_height);

  // Edge case: head is still in the preceding UTC hour/day bucket!
  if (!bucketClosed && effectiveThroughHeight === prevHeight) {
    if (row.tip_swap_before_from !== true || row.tip_reward_before_from !== true || row.tip_pol_before_from !== true) {
      return null;
    }
    const throughTime = new Date(tipMs).toISOString();
    return {
      from,
      through: from,
      throughHeight: effectiveThroughHeight,
      throughTime,
      headSec: Math.floor(tipMs / 1000),
      expectedBlocks: 0,
      empty: true,
      mode: 'ws-live',
      source: 'ws-block-ledger',
      emissionsAsOfHeight: priorEmissionsHeight,
      swaps: null,
      earnings: null,
      rewardAccounting: null
    };
  }

  if (effectiveThroughHeight < prevHeight) return null;
  const expectedBlocks = effectiveThroughHeight - prevHeight;
  const expectedFirst = prevHeight + 1;
  const expectedLast = effectiveThroughHeight;

  const swapObserved = Number(row.swap_observed_blocks);
  const rewardObserved = Number(row.reward_observed_blocks);
  const polObserved = Number(row.pol_observed_blocks);
  if (swapObserved !== expectedBlocks || rewardObserved !== expectedBlocks || polObserved !== expectedBlocks) {
    return null;
  }
  if (Number(row.swap_incomplete_blocks) !== 0 || Number(row.swap_out_of_bounds_blocks) !== 0
    || Number(row.swap_unpriced_blocks) !== 0 || Number(row.null_usd_rows) !== 0
    || Number(row.reward_incomplete_blocks) !== 0 || Number(row.reward_out_of_bounds_blocks) !== 0
    || Number(row.pol_out_of_bounds_blocks) !== 0) {
    return null;
  }
  if (expectedBlocks > 0) {
    if (positiveHeight(row.swap_first_height) !== expectedFirst || positiveHeight(row.swap_last_height) !== expectedLast
      || positiveHeight(row.reward_first_height) !== expectedFirst || positiveHeight(row.reward_last_height) !== expectedLast
      || positiveHeight(row.pol_first_height) !== expectedFirst || positiveHeight(row.pol_last_height) !== expectedLast) {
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

  // Compute inclusive height's exact timestamp and safe bucket exclusive `through` second.
  const lastBlockMs = expectedBlocks > 0 && row.swap_last_block_time_ns && /^\d+$/.test(String(row.swap_last_block_time_ns))
    ? Number(BigInt(row.swap_last_block_time_ns) / NS_PER_MS)
    : tipMs;
  const throughTime = new Date(lastBlockMs).toISOString();
  let through;
  if (bucketClosed && to !== null) {
    through = to;
  } else {
    const rawThrough = Math.max(from + 1, Math.floor(lastBlockMs / 1000) + 1);
    through = to !== null ? Math.min(to - 1, rawThrough) : rawThrough;
  }

  // Verify REVSHARE & Reserve emissions coverage inside the exact same snapshot.
  let revshareMethod = 'finalized-revshare-payouts';
  let revshareComplete = true;
  if (effectiveThroughHeight < FINANCIAL_REVSHARE_FIRST_HEIGHT) {
    revshareMethod = 'before-first-finalized-revshare-payout';
  } else if (expectedBlocks > 0) {
    const revExpectedFirst = Math.max(expectedFirst, FINANCIAL_REVSHARE_FIRST_HEIGHT);
    const revExpectedCount = expectedLast - revExpectedFirst + 1;
    revshareComplete = Number(row.revshare_observed_blocks) === revExpectedCount
      && positiveHeight(row.revshare_first_height) === revExpectedFirst
      && positiveHeight(row.revshare_last_height) === expectedLast
      && /^\d+$/.test(String(row.revshare_e8 ?? ''));
  }

  const emissionsObserved = Number(row.emissions_observed_blocks) || 0;
  const firstMissingEmissions = positiveHeight(row.first_missing_emissions_height);
  const emissionsComplete = emissionsObserved === expectedBlocks
    && firstMissingEmissions === null
    && /^\d+$/.test(String(row.reserve_emissions_e8 ?? ''));
  let emissionsAsOfHeight;
  if (emissionsComplete) {
    emissionsAsOfHeight = expectedBlocks > 0 ? effectiveThroughHeight : priorEmissionsHeight;
  } else if (firstMissingEmissions !== null && firstMissingEmissions > expectedFirst) {
    emissionsAsOfHeight = firstMissingEmissions - 1;
  } else {
    emissionsAsOfHeight = priorEmissionsHeight;
  }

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
    through,
    throughHeight: effectiveThroughHeight,
    throughTime,
    headSec: Math.floor(tipMs / 1000),
    expectedBlocks,
    empty: false,
    mode: 'ws-live',
    source: 'ws-block-ledger',
    emissionsAsOfHeight,
    swaps: {
      startTime: String(from),
      endTime: String(through),
      totalVolume: totalVolumeE8.toString(),
      totalVolumeUSD: totalVolumeUsdE2.toString(),
      totalCount: totalCount.toString()
    },
    earnings: {
      startTime: String(from),
      endTime: String(through),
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
    },
    rewardAccounting: {
      from,
      through,
      throughHeight: effectiveThroughHeight,
      throughTime,
      revshareE8: revshareComplete ? BigInt(row.revshare_e8).toString() : null,
      complete: revshareComplete,
      method: revshareMethod,
      source: 'thorchain-rpc:rev_share.payout',
      reserveEmissionsE8: emissionsComplete ? BigInt(row.reserve_emissions_e8).toString() : null,
      emissionsComplete,
      emissionsMethod: emissionsComplete ? EMISSIONS_METHOD : null,
      emissionsAsOfHeight,
      emissionsExpectedBlocks: expectedBlocks,
      emissionsObservedBlocks: emissionsObserved,
      firstHeight: expectedBlocks > 0 ? expectedFirst : null,
      lastHeight: expectedBlocks > 0 ? expectedLast : null,
      observedBlocks: expectedBlocks,
      expectedBlocks
    }
  };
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
 * Live today [dayStart, throughHeight] snapshot from WS block ledgers for
 * Financials daily service via one atomic DB snapshot proof. Returns null on
 * stale head or any gap/disagreement so caller falls back cleanly to Midgard 5m.
 */
export async function readFinancialsWsLiveDay(client, { dayStart, now = Date.now,
  maxAgeMs = DEFAULT_MAX_AGE_MS, readModel = getReadModel } = {}) {
  const head = await readFinancialsWsHead(client, { now, maxAgeMs });
  if (!head) return null;
  const span = await readFinancialsWsLiveSpan(client, {
    from: dayStart,
    to: dayStart + DAY_SECONDS,
    throughHeight: head.candidateHeight,
    now,
    maxAgeMs,
    readCorePrice: () => readThorNodeCoreRunePriceE8(client, { now, maxAgeMs, readModel })
  });
  if (!span) return null;
  return {
    ...span,
    headSec: Math.max(head.headSec, span.headSec)
  };
}

/**
 * Live current hour + any missing recent completed hours from WS block ledgers
 * for Financials hourly service. Uses atomic readFinancialsWsLiveSpan for the
 * open current hour and fails closed to Midgard on stale head or any gap.
 */
export async function readFinancialsWsHourly(client, { current, missingHours = [], now = Date.now,
  maxAgeMs = DEFAULT_MAX_AGE_MS, readModel = getReadModel } = {}) {
  const head = await readFinancialsWsHead(client, { now, maxAgeMs });
  if (!head) return null;
  const readCorePrice = () => readThorNodeCoreRunePriceE8(client, { now, maxAgeMs, readModel });
  const span = await readFinancialsWsLiveSpan(client, {
    from: current,
    to: current + HOUR_SECONDS,
    throughHeight: head.candidateHeight,
    now,
    maxAgeMs,
    readCorePrice
  });
  if (!span) return null;
  const live = span.empty ? null : {
    from: current,
    through: span.through,
    throughHeight: span.throughHeight,
    throughTime: span.throughTime,
    mode: 'ws-live',
    swaps: span.swaps,
    earnings: span.earnings
  };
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
  return {
    headSec: Math.max(head.headSec, span.headSec),
    through: span.through,
    throughHeight: span.throughHeight,
    throughTime: span.throughTime,
    mode: 'ws-live',
    live,
    hours,
    source: 'ws-block-ledger'
  };
}
