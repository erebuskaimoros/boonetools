import { requestFromProviders } from '../lib/provider-client.js';
import { concurrentBatchWindows } from '../lib/concurrent-batches.js';
import { hasThorchainProviderPair } from '../../../shared/thorchain-provider-pool.js';
import { config } from '../lib/config.js';
import { providerLifecycleHooks } from './provider-cooldown.js';
import { parseFinancialReserveObservation } from './financials-reserve-emissions.js';
import {
  decodedEventText as decoded, eventAttributes, parseFinancialSwapCandidates, parseFinancialPoolSwapFees
} from './financials-swap-candidates.js';

// First positive finalized payout, verified with Liquify's ascending indexed
// `rev_share.payout > 0` block search on 2026-10-13. Earlier intervals have no
// REVSHARE deduction; this says nothing about Midgard's other reconciliation
// differences, and does not make its signed residual a direct emission source.
export const FINANCIAL_REVSHARE_FIRST_HEIGHT = 28146078;
export const FINANCIAL_REVSHARE_FIRST_TIME = '2026-10-07T20:29:31.355014883Z';
const FIRST_PAYOUT_SECONDS = Date.parse(FINANCIAL_REVSHARE_FIRST_TIME) / 1000;
const RPC_MAX_BATCH_SIZE = 10;

function rpcError(details, fallback = 'REVSHARE RPC response failed') {
  const detail = typeof details.data === 'string' ? details.data
    : details.data == null ? '' : JSON.stringify(details.data);
  const error = new Error([details.message || fallback, detail].filter(Boolean).join(': '));
  error.archiveUnavailable = /height.*not available|lowest height|no archive/i.test(error.message);
  return error;
}

const FIXED_REWARD_KEYS = [
  'bond_reward', 'dev_fund_reward', 'income_burn', 'tcy_stake_reward', 'marketing_fund_reward', 'pol_reserve_reward'
];

function parseBlockRewardsBreakdown(events) {
  let eventCount = 0;
  let breakdown = null;
  for (const event of events || []) {
    if (decoded(event?.type).toLowerCase() !== 'rewards') continue;
    eventCount++;
    if (eventCount > 1) return null;
    const attributes = eventAttributes(event);
    const mode = attributes.get('mode');
    if (mode && mode !== 'EndBlock') return null;
    let allRewards = 0n;
    const fixed = {};
    for (const [key, value] of attributes) {
      if (key === 'mode' || key === 'msg_index') continue;
      if (!/^\d+$/.test(value ?? '')) return null;
      const amount = BigInt(value);
      allRewards += amount;
      if (FIXED_REWARD_KEYS.includes(key)) fixed[key] = amount.toString();
    }
    if (FIXED_REWARD_KEYS.some(key => fixed[key] === undefined)) return null;
    breakdown = {
      bondRewardE8: fixed.bond_reward,
      allRewardsE8: allRewards.toString(),
      devFundRewardE8: fixed.dev_fund_reward,
      incomeBurnE8: fixed.income_burn,
      tcyStakeRewardE8: fixed.tcy_stake_reward,
      marketingFundRewardE8: fixed.marketing_fund_reward,
      polReserveRewardE8: fixed.pol_reserve_reward,
      rewardsObserved: true
    };
  }
  return breakdown;
}

// REVSHARE is paid in EndBlock, before the rewards allocations observed by
// Midgard. Transaction-result events are intentionally not a second source.
export function parseFinancialRevshareBlock(payload = {}, expectedHeight) {
  if (payload.error) throw rpcError(payload.error);
  const result = payload.result ?? payload;
  const finalize = result.result_finalize_block ?? result.result_end_block ?? result;
  const height = Number(result.height ?? result.block?.header?.height);
  if (!Number.isSafeInteger(height) || height < 1
    || (expectedHeight !== undefined && height !== Number(expectedHeight))) {
    throw new Error('REVSHARE response has the wrong block height');
  }
  let events;
  if (Object.hasOwn(finalize, 'events')) events = finalize.events;
  else if (Object.hasOwn(finalize, 'finalize_block_events')) events = finalize.finalize_block_events;
  else if (Object.hasOwn(finalize, 'end_block_events')) events = finalize.end_block_events;
  else throw new Error('REVSHARE finalized events are unavailable');
  if (events !== null && !Array.isArray(events)) throw new Error('Invalid REVSHARE finalized events');
  let total = 0n;
  for (const event of events || []) {
    if (decoded(event.type).toLowerCase() !== 'rev_share') continue;
    const attributes = eventAttributes(event);
    const payout = attributes.get('payout');
    if (!/^\d+$/.test(payout ?? '')) throw new Error(`Invalid REVSHARE payout at block ${height}`);
    total += BigInt(payout);
  }
  let reserveObservation = null;
  let reserveObservationError = '';
  try { reserveObservation = parseFinancialReserveObservation(payload, height); }
  catch (error) { reserveObservationError = error.message; }
  const rewardsBreakdown = parseBlockRewardsBreakdown(events);
  // Limit swaps cancelled via MsgModifyLimitSwap emit their closing
  // `streaming_swap` event in tx results rather than finalize_block_events.
  // Keep REVSHARE, rewards, and pool fees strictly on finalized block events.
  const transactions = Array.isArray(finalize.tx_results)
    ? finalize.tx_results
    : Array.isArray(finalize.txs_results)
      ? finalize.txs_results
      : Array.isArray(result.txs_results)
        ? result.txs_results
        : Array.isArray(result.tx_results)
          ? result.tx_results
          : [];
  const txStreamingCompletions = [];
  for (const transaction of transactions) {
    if (Number(transaction?.code ?? 0) !== 0) continue;
    for (const entry of transaction?.events || []) {
      if (decoded(entry?.type).toLowerCase() === 'streaming_swap') {
        txStreamingCompletions.push(entry);
      }
    }
  }
  const swapEvents = txStreamingCompletions.length
    ? [...(events || []), ...txStreamingCompletions]
    : (events || []);
  return { height, revshareE8: total.toString(), reserveObservation,
    ...(rewardsBreakdown ? { rewardsBreakdown } : {}),
    ...(reserveObservationError ? { reserveObservationError } : {}),
    swapCandidates: parseFinancialSwapCandidates(swapEvents), poolSwapFees: parseFinancialPoolSwapFees(events) };
}

export async function saveFinancialRewardBlocks(client, observations = []) {
  if (!observations.length) return 0;
  // boonetools-financials (financials-reserve-service.js) is the sole writer of
  // derived reserve_emissions_e8, emissions_method, and emissions_evidence.
  // Raw listener/archive observations are enforced observation-only at this boundary.
  const rows = observations.map((observation) => {
    const height = Number(observation.height);
    const timestamp = Date.parse(observation.blockTime ?? observation.block_time);
    const value = String(observation.revshareE8 ?? observation.revshare_e8 ?? '');
    const reserveObservation = observation.reserveObservation ?? observation.reserve_observation ?? null;
    if (!Number.isSafeInteger(height) || height < 1
      || !Number.isFinite(timestamp) || !/^\d+$/.test(value)
      || reserveObservation !== null && (reserveObservation.schemaVersion !== 1 || reserveObservation.height !== height)) {
      throw new Error('Invalid finalized REVSHARE observation');
    }
    const rewards = observation.rewardsBreakdown ?? null;
    const rewardInt = value => value == null ? null : /^\d+$/.test(String(value)) ? BigInt(String(value)).toString() : null;
    const bondRewardE8 = rewardInt(rewards?.bondRewardE8 ?? observation.bondRewardE8 ?? observation.bond_reward_e8);
    const allRewardsE8 = rewardInt(rewards?.allRewardsE8 ?? observation.allRewardsE8 ?? observation.all_rewards_e8);
    const devFundRewardE8 = rewardInt(rewards?.devFundRewardE8 ?? observation.devFundRewardE8 ?? observation.dev_fund_reward_e8);
    const incomeBurnE8 = rewardInt(rewards?.incomeBurnE8 ?? observation.incomeBurnE8 ?? observation.income_burn_e8);
    const tcyStakeRewardE8 = rewardInt(rewards?.tcyStakeRewardE8 ?? observation.tcyStakeRewardE8 ?? observation.tcy_stake_reward_e8);
    const marketingFundRewardE8 = rewardInt(rewards?.marketingFundRewardE8 ?? observation.marketingFundRewardE8 ?? observation.marketing_fund_reward_e8);
    const polReserveRewardE8 = rewardInt(rewards?.polReserveRewardE8 ?? observation.polReserveRewardE8 ?? observation.pol_reserve_reward_e8);
    const rewardsObserved = Boolean(bondRewardE8 !== null && allRewardsE8 !== null
      && (rewards?.rewardsObserved ?? observation.rewardsObserved ?? observation.rewards_observed ?? true));
    return { height, block_time: new Date(timestamp).toISOString(), revshare_e8: BigInt(value).toString(),
      reserve_observation: reserveObservation,
      bond_reward_e8: rewardsObserved ? bondRewardE8 : null,
      all_rewards_e8: rewardsObserved ? allRewardsE8 : null,
      dev_fund_reward_e8: rewardsObserved ? devFundRewardE8 : null,
      income_burn_e8: rewardsObserved ? incomeBurnE8 : null,
      tcy_stake_reward_e8: rewardsObserved ? tcyStakeRewardE8 : null,
      marketing_fund_reward_e8: rewardsObserved ? marketingFundRewardE8 : null,
      pol_reserve_reward_e8: rewardsObserved ? polReserveRewardE8 : null,
      rewards_observed: rewardsObserved,
      source: String(observation.source || 'thorchain-rpc:rev_share.payout') };
  });
  const swaps = new Map(), fees = new Map(), poolFees = new Map(), poolBlocks = new Map();
  observations.forEach((observation, index) => {
    const { height, block_time } = rows[index];
    if (observation.poolSwapFees) {
      poolBlocks.set(height, { height, block_time, attribution_complete: observation.poolSwapFees.complete === true });
      for (const fee of observation.poolSwapFees.fees || []) poolFees.set(`${height}/${fee.txId}/${fee.asset}`,
        { height, block_time, tx_id: fee.txId, asset: fee.asset, fee_rune_e8: fee.feeRuneE8 });
    }
    for (const swap of Array.isArray(observation.swapCandidates) ? observation.swapCandidates : []) {
      if (!swap?.txId || !swap.inputAsset || !/^\d+$/.test(swap.inputE8 ?? '')
        || !/^\d+$/.test(swap.runeValueE8 ?? '')) continue;
      const { height, block_time: seenAt } = rows[index];
      fees.set(`${height}:${swap.txId}`, { tx_id: swap.txId, height,
        fee_rune_e8: /^\d+$/.test(swap.feeRuneE8 ?? '') ? swap.feeRuneE8 : null,
        swapped_rune_e8: /^\d+$/.test(swap.swappedRuneE8 ?? '') ? swap.swappedRuneE8 : null });
      swaps.set(swap.txId, mergeSwapCandidate(swaps.get(swap.txId), { tx_id: swap.txId, day: seenAt.slice(0, 10),
        first_height: height, first_seen_at: seenAt, input_asset: swap.inputAsset, input_e8: swap.inputE8,
        rune_value_e8: swap.runeValueE8, output_asset: swap.outputAsset || '', streaming: Boolean(swap.streaming),
        started: Boolean(swap.started), complete: Boolean(swap.complete), completed_at: swap.complete ? seenAt : null }));
    }
  });
  // Candidates commit with their block: a block is never observed without them.
  // Live (ascending) and repair (descending) arrivals merge to the same row:
  // a start record dates it and a completion record sizes it.
  const result = await client.query(
    `with pool_blocks as (
       insert into financials_pool_swap_blocks (height, block_time, attribution_complete)
       select height, block_time, attribution_complete from jsonb_to_recordset($4::jsonb)
         as incoming(height bigint, block_time timestamptz, attribution_complete boolean)
       where block_time >= (select pool_started_at from financials_swap_ledger)
       on conflict (height) do nothing
     ), inserted_pool_fees as (
       insert into financials_swap_pool_fee_blocks (tx_id, asset, height, fee_rune_e8)
       select tx_id, asset, height, fee_rune_e8 from jsonb_to_recordset($5::jsonb)
         as incoming(tx_id text, asset text, height bigint, block_time timestamptz, fee_rune_e8 numeric)
       where block_time >= (select pool_started_at from financials_swap_ledger)
       on conflict do nothing returning tx_id, asset, fee_rune_e8
     ), pool_totals as (
       insert into financials_swap_pool_fees as current (tx_id, asset, fee_rune_e8)
       select tx_id, asset, sum(fee_rune_e8) from inserted_pool_fees group by tx_id, asset
       on conflict (asset, tx_id) do update set fee_rune_e8 = current.fee_rune_e8 + excluded.fee_rune_e8
     ), inserted_fees as (
       insert into financials_swap_fee_blocks (tx_id, height, fee_rune_e8, swapped_rune_e8)
       select tx_id, height, fee_rune_e8, swapped_rune_e8 from jsonb_to_recordset($3::jsonb)
         as incoming(tx_id text, height bigint, fee_rune_e8 numeric, swapped_rune_e8 numeric)
       on conflict (tx_id, height) do nothing returning tx_id, fee_rune_e8, swapped_rune_e8
     ), fee_totals as (
       select tx_id,
         case when bool_and(fee_rune_e8 is not null) then sum(fee_rune_e8) end as fee_rune_e8,
         case when bool_and(swapped_rune_e8 is not null) then sum(swapped_rune_e8) end as swapped_rune_e8
       from inserted_fees group by tx_id
     ), swap_candidates as (
       insert into financials_swap_candidates as candidate (
         tx_id, day, first_height, first_seen_at, input_asset, input_e8, rune_value_e8, output_asset,
         streaming, started, complete, completed_at, fee_rune_e8, swapped_rune_e8
       )
       select incoming.tx_id, day, first_height, first_seen_at, input_asset, input_e8, rune_value_e8, output_asset,
         streaming, started, complete, completed_at,
         case when totals.tx_id is null then 0 else totals.fee_rune_e8 end,
         case when totals.tx_id is null then 0 else totals.swapped_rune_e8 end
       from jsonb_to_recordset($2::jsonb) as incoming (
         tx_id text, day date, first_height bigint, first_seen_at timestamptz, input_asset text, input_e8 numeric,
         rune_value_e8 numeric, output_asset text, streaming boolean, started boolean, complete boolean, completed_at timestamptz
       )
       left join fee_totals totals on totals.tx_id = incoming.tx_id
       on conflict (tx_id) do update set
         (first_height, first_seen_at, day, started) = (
           select case when dating.incoming then excluded.first_height else candidate.first_height end,
             case when dating.incoming then excluded.first_seen_at else candidate.first_seen_at end,
             case when dating.incoming then excluded.day else candidate.day end,
             candidate.started or excluded.started
           from (select excluded.started and not candidate.started as incoming) as dating),
         (input_asset, input_e8, rune_value_e8, output_asset, complete, completed_at) = (
           select case when sizing.incoming then excluded.input_asset else candidate.input_asset end,
             case when sizing.incoming then excluded.input_e8 else candidate.input_e8 end,
             case when sizing.incoming and excluded.rune_value_e8 > 0 then excluded.rune_value_e8 else candidate.rune_value_e8 end,
             case when sizing.incoming and excluded.output_asset <> '' then excluded.output_asset else candidate.output_asset end,
             candidate.complete or excluded.complete,
             case when sizing.incoming then excluded.completed_at else candidate.completed_at end
           from (select excluded.complete and not candidate.complete as incoming) as sizing),
         streaming = candidate.streaming or excluded.streaming,
         fee_rune_e8 = candidate.fee_rune_e8 + excluded.fee_rune_e8,
         swapped_rune_e8 = candidate.swapped_rune_e8 + excluded.swapped_rune_e8
     )
     insert into financials_reward_blocks as current (
       height, block_time, revshare_e8, source, reserve_observation,
       bond_reward_e8, all_rewards_e8, dev_fund_reward_e8, income_burn_e8, tcy_stake_reward_e8,
       marketing_fund_reward_e8, pol_reserve_reward_e8, rewards_observed
     )
     select height, block_time, revshare_e8, source, reserve_observation,
       bond_reward_e8, all_rewards_e8, dev_fund_reward_e8, income_burn_e8, tcy_stake_reward_e8,
       marketing_fund_reward_e8, pol_reserve_reward_e8, rewards_observed
     from jsonb_to_recordset($1::jsonb) as incoming (
       height bigint, block_time timestamptz, revshare_e8 numeric, source text,
       reserve_observation jsonb,
       bond_reward_e8 numeric, all_rewards_e8 numeric, dev_fund_reward_e8 numeric, income_burn_e8 numeric,
       tcy_stake_reward_e8 numeric, marketing_fund_reward_e8 numeric, pol_reserve_reward_e8 numeric,
       rewards_observed boolean
     )
     on conflict (height) do update set
       reserve_observation = coalesce(current.reserve_observation, excluded.reserve_observation),
       bond_reward_e8 = case when not current.rewards_observed and excluded.rewards_observed then excluded.bond_reward_e8 else current.bond_reward_e8 end,
       all_rewards_e8 = case when not current.rewards_observed and excluded.rewards_observed then excluded.all_rewards_e8 else current.all_rewards_e8 end,
       dev_fund_reward_e8 = case when not current.rewards_observed and excluded.rewards_observed then excluded.dev_fund_reward_e8 else current.dev_fund_reward_e8 end,
       income_burn_e8 = case when not current.rewards_observed and excluded.rewards_observed then excluded.income_burn_e8 else current.income_burn_e8 end,
       tcy_stake_reward_e8 = case when not current.rewards_observed and excluded.rewards_observed then excluded.tcy_stake_reward_e8 else current.tcy_stake_reward_e8 end,
       marketing_fund_reward_e8 = case when not current.rewards_observed and excluded.rewards_observed then excluded.marketing_fund_reward_e8 else current.marketing_fund_reward_e8 end,
       pol_reserve_reward_e8 = case when not current.rewards_observed and excluded.rewards_observed then excluded.pol_reserve_reward_e8 else current.pol_reserve_reward_e8 end,
       rewards_observed = current.rewards_observed or excluded.rewards_observed
     where current.reserve_observation is null and excluded.reserve_observation is not null
        or not current.rewards_observed and excluded.rewards_observed`,
    [JSON.stringify(rows), JSON.stringify([...swaps.values()]), JSON.stringify([...fees.values()]),
      JSON.stringify([...poolBlocks.values()]), JSON.stringify([...poolFees.values()])]
  );
  return result.rowCount || 0;
}

// Same rule as the SQL merge: the start owns the day, the completion the size.
function mergeSwapCandidate(current, next) {
  if (!current) return next;
  const dated = next.started && !current.started ? next : current;
  const incomingComplete = Boolean(next.complete && !current.complete);
  const sized = incomingComplete ? next : current;
  return {
    ...sized,
    rune_value_e8: incomingComplete && BigInt(next.rune_value_e8 || 0) === 0n ? current.rune_value_e8 : sized.rune_value_e8,
    output_asset: incomingComplete && !next.output_asset ? current.output_asset : sized.output_asset,
    first_height: dated.first_height,
    first_seen_at: dated.first_seen_at,
    day: dated.day,
    started: dated.started,
    streaming: current.streaming || next.streaming
  };
}

function windowEvidence(from, through) {
  return { from, through, revshareE8: null, complete: false,
    reserveEmissionsE8: null, emissionsComplete: false, emissionsMethod: null,
    method: 'finalized-revshare-payouts', source: 'thorchain-rpc:rev_share.payout',
    firstHeight: null, lastHeight: null, observedBlocks: 0, expectedBlocks: null };
}

// Returns a UTC-day map for [from, through), with Unix-second boundaries. A
// partial final day uses exactly the caller's cutoff, not the latest live tip.
// Boundaries come from the already-acquired SIPOL ledger. An omitted boundary
// or even one missing payout block makes that interval unavailable.
export async function readFinancialRewardAccountingDays(client, { from, through }) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(through) || through <= from
    || through - from > 4096 * 86400) throw new Error('Invalid REVSHARE accounting window');
  const days = {};
  const windows = [];
  for (let cursor = from; cursor < through;) {
    const end = Math.min(through, (Math.floor(cursor / 86400) + 1) * 86400);
    const day = new Date(cursor * 1000).toISOString().slice(0, 10);
    days[day] = windowEvidence(cursor, end);
    if (end <= FIRST_PAYOUT_SECONDS) {
      Object.assign(days[day], { revshareE8: '0', complete: true, expectedBlocks: 0,
        method: 'before-first-finalized-revshare-payout' });
    }
    windows.push({ from: cursor, through: end });
    cursor = end;
  }
  if (!windows.length) return days;
  const { rows } = await client.query(
    `select windows.from, windows.through,
            previous.height::text as previous_height, following.height::text as next_height,
            observed.first_height::text, observed.last_height::text,
            observed.observed_blocks::text, observed.revshare_e8::text,
            observed.revshare_first_height::text, observed.revshare_last_height::text,
            observed.revshare_observed_blocks::text, observed.emissions_observed_blocks::text,
            observed.reserve_emissions_e8::text
     from jsonb_to_recordset($1::jsonb) as windows("from" bigint, through bigint)
     left join lateral (
       select height from system_income_pol_blocks
       where block_time < to_timestamp(windows.from)
       order by block_time desc, height desc limit 1
     ) previous on true
     left join lateral (
       select height from system_income_pol_blocks
       where block_time >= to_timestamp(windows.through)
       order by block_time, height limit 1
     ) following on true
     left join lateral (
       select min(height) as first_height, max(height) as last_height,
              count(*) as observed_blocks, coalesce(sum(revshare_e8), 0) as revshare_e8,
              min(height) filter (where height >= $2) as revshare_first_height,
              max(height) filter (where height >= $2) as revshare_last_height,
              count(*) filter (where height >= $2) as revshare_observed_blocks,
              count(*) filter (where reserve_emissions_e8 is not null
                and emissions_method = 'historical-reserve-formula-v1') as emissions_observed_blocks,
              coalesce(sum(reserve_emissions_e8) filter (
                where emissions_method = 'historical-reserve-formula-v1'), 0) as reserve_emissions_e8
       from financials_reward_blocks
       where block_time >= to_timestamp(windows.from)
         and block_time < to_timestamp(windows.through)
     ) observed on true`,
    [JSON.stringify(windows), FINANCIAL_REVSHARE_FIRST_HEIGHT]
  );
  for (const row of rows) {
    const start = Number(row.from);
    const end = Number(row.through);
    const day = new Date(start * 1000).toISOString().slice(0, 10);
    const evidence = days[day];
    if (!evidence || evidence.from !== start || evidence.through !== end) continue;
    const previous = row.previous_height == null ? null : Number(row.previous_height);
    const following = row.next_height == null ? null : Number(row.next_height);
    const first = row.first_height == null ? null : Number(row.first_height);
    const last = row.last_height == null ? null : Number(row.last_height);
    const observed = Number(row.observed_blocks);
    const revshareFirst = row.revshare_first_height == null ? first : Number(row.revshare_first_height);
    const revshareLast = row.revshare_last_height == null ? last : Number(row.revshare_last_height);
    const revshareObserved = Number(row.revshare_observed_blocks ?? row.observed_blocks);
    const expectedFirst = start <= FIRST_PAYOUT_SECONDS ? FINANCIAL_REVSHARE_FIRST_HEIGHT
      : previous === null ? null : previous + 1;
    const expectedLast = following === null ? null : following - 1;
    const expected = expectedFirst !== null && expectedLast !== null
      ? Math.max(0, expectedLast - expectedFirst + 1) : null;
    const complete = expected !== null && revshareObserved === expected
      && following !== null && (previous === null || following > previous)
      && (expected === 0 || revshareFirst === expectedFirst && revshareLast === expectedLast)
      && /^\d+$/.test(String(row.revshare_e8 ?? ''));
    Object.assign(evidence, { firstHeight: first, lastHeight: last,
      observedBlocks: observed, expectedBlocks: expected });
    if (end > FIRST_PAYOUT_SECONDS) Object.assign(evidence, { complete,
      revshareE8: complete ? BigInt(row.revshare_e8).toString() : null });
    const emissionsExpected = previous !== null && following !== null && following > previous
      ? following - previous - 1 : null;
    const emissionsComplete = emissionsExpected !== null && observed === emissionsExpected
      && Number(row.emissions_observed_blocks) === emissionsExpected
      && (emissionsExpected === 0 || first === previous + 1 && last === following - 1)
      && /^\d+$/.test(String(row.reserve_emissions_e8 ?? ''));
    Object.assign(evidence, { emissionsExpectedBlocks: emissionsExpected,
      emissionsObservedBlocks: Number(row.emissions_observed_blocks) || 0, emissionsComplete,
      reserveEmissionsE8: emissionsComplete ? BigInt(row.reserve_emissions_e8).toString() : null,
      emissionsMethod: emissionsComplete ? 'historical-reserve-formula-v1' : null });
  }
  return days;
}

export async function readFinancialRewardAccounting(client, window) {
  const days = await readFinancialRewardAccountingDays(client, window);
  const intervals = Object.values(days);
  if (intervals.length !== 1) throw new Error('Use daily REVSHARE accounting for a multi-day window');
  return intervals[0];
}

export async function fetchFinancialRewardBlockBatch(client, heights, { signal, transport = requestFromProviders } = {}) {
  if (!heights.length || heights.length > RPC_MAX_BATCH_SIZE) {
    throw new Error(`Invalid REVSHARE RPC batch size (maximum ${RPC_MAX_BATCH_SIZE})`);
  }
  signal?.throwIfAborted();
  const hooks = providerLifecycleHooks({ client, scope: 'financials-revshare-archive' });
  const payload = await transport({
    bases: config.rpcRestUrls, path: '/', timeoutMs: 30_000,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'x-client-id': 'BooneTools-Financials' },
    request: { method: 'POST', signal, body: JSON.stringify(heights.map((height) => ({
      jsonrpc: '2.0', id: String(height), method: 'block_results', params: { height: String(height) }
    }))) },
    ...hooks,
    beforeRequest: async (context) => {
      signal?.throwIfAborted();
      await hooks.beforeRequest(context);
      signal?.throwIfAborted();
    },
    // An intentional collector shutdown is not a provider outage. Independent
    // request deadlines and real errors still retain their shared cooldowns.
    onProviderError: (error, context) => signal?.aborted && (error === signal.reason || error.name === 'AbortError')
      ? undefined : hooks.onProviderError(error, context)
  });
  // NativeSwap unwraps a single-item JSON-RPC batch. Match the requested ID
  // before normalizing; the existing parser still verifies the result height.
  return heights.length === 1 && payload && !Array.isArray(payload)
    && String(payload.id) === String(heights[0]) ? [payload] : payload;
}

// Reuses durable SIPOL timestamps, does not reread headers, and never runs in
// public request handlers. The listener supplies steady-state observations;
// this bounded background repair handles deployment history and missed blocks.
export async function repairFinancialRewardBlocks(client, options = {}) {
  const limit = Math.max(1, Math.min(5000, Math.trunc(options.limit ?? 300)));
  const batchSize = Math.max(1, Math.min(RPC_MAX_BATCH_SIZE, Math.trunc(options.batchSize ?? RPC_MAX_BATCH_SIZE)));
  const now = options.now || Date.now;
  const deadline = now() + Math.max(1, Number(options.budgetMs ?? 20_000));
  const minHeight = Math.max(1, Math.trunc(options.minHeight
    ?? (options.from == null ? FINANCIAL_REVSHARE_FIRST_HEIGHT : 1)));
  const from = options.from == null ? null : Number(options.from);
  if (!Number.isSafeInteger(minHeight) || from !== null && !Number.isSafeInteger(from)) {
    throw new Error('Invalid reward repair start boundary');
  }
  const { rows } = await client.query(
    `select blocks.height::text, blocks.block_time
     from system_income_pol_blocks blocks
     left join financials_reward_blocks rewards on rewards.height = blocks.height
     where blocks.height >= $1 and (rewards.height is null or rewards.reserve_observation is null)
       and ($3::bigint is null or blocks.block_time >= to_timestamp($3))
     order by blocks.height desc limit $2`,
    [minHeight, limit, from]
  );
  const fetchBatch = options.fetchBatch || ((heights) => fetchFinancialRewardBlockBatch(client, heights, options));
  const save = options.save || saveFinancialRewardBlocks;
  let repaired = 0;
  let reserveObserved = 0;
  const windows = concurrentBatchWindows(rows, (batch) => fetchBatch(batch.map((row) => Number(row.height))), {
    batchSize, concurrency: options.batchConcurrency ?? (config.thorchainProviderBalancingEnabled && hasThorchainProviderPair(config.rpcRestUrls) ? 2 : 1),
    delayMs: options.requestSpacingMs ?? 250, signal: options.signal, shouldContinue: () => now() < deadline
  });
  for await (const window of windows) {
    let failure;
    for (const outcome of window) {
      if (outcome.status === 'rejected') { failure ||= outcome.reason; continue; }
      const batch = outcome.items;
      const payload = outcome.value;
      if (!Array.isArray(payload)) {
        failure ||= payload?.error ? rpcError(payload.error, 'REVSHARE RPC batch failed')
          : new Error('Invalid REVSHARE RPC batch response');
        continue;
      }
      const byId = new Map(payload.map((entry) => [String(entry.id), entry]));
      const observations = [];
      for (const row of batch) {
        try {
          const result = byId.get(String(row.height));
          if (!result) throw new Error(`REVSHARE batch is missing block ${row.height}`);
          observations.push({ ...parseFinancialRevshareBlock(result, Number(row.height)),
            blockTime: row.block_time, source: 'thorchain-rpc:rev_share.payout' });
        } catch (error) { failure ||= error; }
      }
      if (observations.length) {
        await save(client, observations);
        repaired += observations.length;
        reserveObserved += observations.filter((observation) => observation.reserveObservation !== null).length;
      }
    }
    if (failure) throw failure;
  }
  return { requested: rows.length, repaired, reserveObserved,
    complete: rows.length < limit && repaired === rows.length && reserveObserved === repaired };
}
