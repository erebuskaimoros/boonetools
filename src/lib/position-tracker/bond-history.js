/**
 * Churn-by-churn bond history for the Position Tracker. Per-address rows
 * follow the classic Bond Tracker's decomposition (BondTrackerV2.svelte), so
 * a single address reads the same in both tools; several addresses merge into
 * one portfolio series by churn height.
 */

import { calculateAPR, calculateAPY } from '../utils/calculations.js';

/** Stack moves smaller than 0.1 RUNE are reward rounding, not bond or unbond. */
export const BOND_EVENT_MIN = 1e7;

export const isBondEvent = (bondChange) => Math.abs(bondChange || 0) >= BOND_EVENT_MIN;

/**
 * The classic Bond Tracker's cards for one or several providers. Live bond
 * rows use whole RUNE; churn snapshots use THORChain's 1e8 base units.
 */
export function summarizeBondMetrics(rows = [], history = []) {
  const number = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
  const bondRune = rows.reduce((total, row) => total + number(row.bond), 0);
  const pendingRewardRune = rows.reduce((total, row) => total + number(row.pendingReward), 0);
  const weightedApr = rows.reduce((total, row) => {
    // Compound the portfolio once, after combining rewards/principal. Averaging
    // already compounded node APYs overstates yield when their rewards differ.
    // Older rows that only contain APY can recover the same daily-compounded APR.
    const rowApy = number(row.apy);
    const rowApr = row.apr != null && Number.isFinite(Number(row.apr))
      ? Number(row.apr)
      : rowApy > -1 ? 365 * Math.expm1(Math.log1p(rowApy) / 365) : 0;
    return total + number(row.bond) * rowApr;
  }, 0);
  const yieldAvailable = rows.every((row) => row.apy != null && Number.isFinite(Number(row.apy)));
  const apr = yieldAvailable ? (bondRune > 0 ? weightedApr / bondRune : 0) : null;
  const apy = yieldAvailable ? number(calculateAPY(apr)) : null;
  const annualOperatorFeeRune = yieldAvailable
    ? rows.reduce((total, row) => total + number(row.annualOperatorFeeRune), 0)
    : null;
  const pendingOperatorFeeRune = rows.reduce((total, row) => total + number(row.pendingOperatorFee), 0);
  const nodes = [...new Set(rows.map((row) => row.nodeAddress).filter(Boolean))];
  const node = nodes.length === 1 ? rows.find((row) => row.nodeAddress === nodes[0]) : null;
  const netBondChange = history.reduce((total, entry) => total + (isBondEvent(entry.bondChange) ? number(entry.bondChange) : 0), 0);
  const firstStack = number(history[0]?.runeStack);
  const totalRewards = history.length >= 2 ? number(history.at(-1).runeStack) - firstStack - netBondChange : 0;

  return {
    bondRune,
    pendingRewardRune,
    pendingOperatorFeeRune,
    apr,
    apy,
    annualRewardRune: yieldAvailable ? bondRune * apy : null,
    annualOperatorFeeRune,
    nodeCount: nodes.length,
    nodeFee: node ? number(node.operatorFee) : null,
    nodeAddress: node?.nodeAddress || '',
    totalRewardsRune: totalRewards / 1e8,
    totalRewardsUsd: history.length >= 2
      ? history.reduce((total, entry, index) => {
        if (index === 0) return total;
        const slash = number(entry.bondSlash) > 0 ? number(entry.bondSlash) : 0;
        return total + ((number(entry.reward) - slash) / 1e8) * number(entry.runePrice);
      }, 0)
      : 0,
    netBondChangeRune: netBondChange / 1e8,
    rewardPercent: firstStack > 0 ? (totalRewards / firstStack) * 100 : 0
  };
}

/** Net RUNE earned at a churn in 1e8 base units: bond reward plus verified operator fee minus verified direct bond slashes. */
export function churnEarnedRune(entry) {
  const reward = Number(entry?.reward) || 0;
  const operatorFee = Number(entry?.operatorFee) > 0 ? Number(entry.operatorFee) : 0;
  const bondSlash = Number(entry?.bondSlash) > 0 ? Number(entry.bondSlash) : 0;
  return reward + operatorFee - bondSlash;
}

function withYield(entry, prev, reward, operatorFee = 0, bondSlash = 0) {
  const periodSeconds = entry.timestampSec - prev.timestampSec;
  if (!(prev.runeStack > 0) || !(periodSeconds > 0)) return 0;
  const slash = Number(bondSlash) > 0 ? Number(bondSlash) : 0;
  const bondApr = calculateAPR(reward - slash, prev.runeStack, periodSeconds);
  // Bond rewards compound automatically inside the bond stack; operator fees
  // are paid out to the wallet, so add their simple annualized rate rather
  // than compounding them on top of the bond principal.
  const fee = Number(operatorFee) > 0 ? Number(operatorFee) : 0;
  const operatorFeeApr = fee > 0 ? calculateAPR(fee, prev.runeStack, periodSeconds) : 0;
  const bondApy = bondApr <= -365 ? -1 : calculateAPY(bondApr);
  return bondApy + operatorFeeApr;
}

/** Turn `/bond-history` rows into per-churn reward, bond slash, bond change and APY. */
export function buildChurnHistory(rows) {
  const results = (rows || []).map((row) => ({
    height: row.churn_height,
    timestampSec: row.churn_timestamp,
    date: new Date(row.churn_timestamp * 1000),
    runeStack: row.rune_stack,
    userBond: row.user_bond != null ? row.user_bond : null,
    usdValue: (row.rune_stack / 1e8) * row.rune_price,
    runePrice: row.rune_price,
    ratesJson: row.rates_json || null,
    operatorFee: row.operator_fee == null ? null : Number(row.operator_fee),
    bondSlash: row.bond_slash == null ? null : Number(row.bond_slash)
  }));

  return results.map((entry, index) => {
    if (index === 0) return { ...entry, earned: 0, reward: 0, bondChange: 0, apy: 0 };
    const prev = results[index - 1];
    const earned = entry.runeStack - prev.runeStack;
    // With the bond split out, reward is this churn's payout and bondChange is
    // the user's own bond/unbond (excluding direct bond slashes, which are
    // tracked separately so they show as slashes rather than fake unbonds).
    const slash = entry.bondSlash > 0 ? entry.bondSlash : 0;
    let reward = earned;
    let bondChange = 0;
    if (entry.userBond != null) {
      reward = entry.runeStack - entry.userBond;
      bondChange = entry.userBond - prev.runeStack + slash;
    }
    return { ...entry, earned, reward, bondChange, apy: withYield(entry, prev, reward, entry.operatorFee, slash) };
  });
}

/**
 * Merge per-address histories by churn height. An address keeps its last
 * snapshot between rows (histories refresh independently, so one can lag),
 * and one that starts after the first churn joins as a bond event.
 */
export function combineChurnHistories(histories) {
  const series = (histories || []).filter((rows) => rows?.length);
  if (series.length <= 1) return series[0] || [];

  const heights = [...new Set(series.flatMap((rows) => rows.map((row) => row.height)))].sort((a, b) => a - b);
  const cursors = series.map(() => -1);
  const combined = [];

  for (const height of heights) {
    let runeStack = 0;
    let reward = 0;
    let bondChange = 0;
    let operatorFee = 0;
    let feeUnavailable = false;
    let bondSlash = 0;
    let slashUnavailable = false;
    /** @type {ReturnType<typeof buildChurnHistory>[number] | null} */
    let sample = null;

    series.forEach((rows, seriesIndex) => {
      let index = cursors[seriesIndex];
      while (index + 1 < rows.length && rows[index + 1].height <= height) index += 1;
      cursors[seriesIndex] = index;
      if (index < 0) return;
      const row = rows[index];
      runeStack += row.runeStack;
      if (row.height !== height) {
        feeUnavailable = true; // A missing payout is not another copy of the last one.
        slashUnavailable = true;
        return;
      }
      if (row.operatorFee == null) feeUnavailable = true;
      else operatorFee += row.operatorFee;
      if (row.bondSlash == null) slashUnavailable = true;
      else bondSlash += row.bondSlash;
      sample = sample || row;
      if (index > 0) {
        reward += row.reward;
        bondChange += row.bondChange;
      } else if (height !== heights[0]) {
        bondChange += row.runeStack;
      }
    });
    if (!sample) continue; // unreachable: every height came from some address's row

    const entry = {
      height,
      timestampSec: sample.timestampSec,
      date: sample.date,
      runeStack,
      userBond: null,
      usdValue: (runeStack / 1e8) * sample.runePrice,
      runePrice: sample.runePrice,
      ratesJson: sample.ratesJson,
      operatorFee: feeUnavailable ? null : operatorFee,
      bondSlash: slashUnavailable && bondSlash === 0 ? null : bondSlash
    };
    const prev = combined[combined.length - 1];
    combined.push(prev
      ? { ...entry, earned: runeStack - prev.runeStack, reward, bondChange, apy: withYield(entry, prev, reward, entry.operatorFee, entry.bondSlash) }
      : { ...entry, earned: 0, reward: 0, bondChange: 0, apy: 0 });
  }
  return combined;
}

/** Union of per-address churn height → bond/unbond tx hash maps. */
export function mergeBondTxMaps(maps) {
  const merged = {};
  for (const map of maps || []) {
    for (const [height, hashes] of Object.entries(map || {})) {
      merged[height] = [...(merged[height] || []), ...hashes];
    }
  }
  return merged;
}

export function churnCsvRows(
  history,
  includeOperatorFee = history.some((row) => row.operatorFee > 0),
  includeBondSlash = history.some((row) => row.bondSlash > 0)
) {
  return [...history].reverse().map((churn) => ({
    date: churn.date.toISOString().slice(0, 10),
    reward_rune: (churn.reward / 1e8).toFixed(4),
    ...(includeBondSlash ? { bond_slash_rune: churn.bondSlash == null ? '' : (churn.bondSlash / 1e8).toFixed(4) } : {}),
    ...(includeOperatorFee ? { operator_fee_rune: churn.operatorFee == null ? '' : (churn.operatorFee / 1e8).toFixed(4) } : {}),
    bond_change_rune: (churn.bondChange / 1e8).toFixed(4),
    apy_pct: (churn.apy * 100).toFixed(2),
    stack_rune: (churn.runeStack / 1e8).toFixed(4),
    rune_price_usd: churn.runePrice.toFixed(4),
    usd_value: churn.usdValue.toFixed(2)
  }));
}
