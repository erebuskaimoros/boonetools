/**
 * Plain-language breakdown figures for the Bond Providers "Breakdown" tab,
 * derived from the model built by `buildBondProvidersModel`.
 */

const sum = (values) => values.reduce((total, value) => total + value, 0);
const pct = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);

export const BOND_SOURCE_GROUPS = Object.freeze([
  {
    id: 'operator',
    label: 'Node operators',
    detail: 'Bond the operator address holds on its own node'
  },
  {
    id: 'probable-operator',
    label: 'Probable operator wallets',
    detail: 'Bond from other addresses on nodes charging a 99.99–100% fee. Nobody else would accept that fee, so this is almost certainly the operator’s own cold wallet'
  },
  {
    id: 'brune',
    label: 'bRUNE liquid bonding',
    detail: 'One smart contract (rujira-brune) pooling many liquid-staking depositors'
  },
  {
    id: 'provider',
    label: 'Independent providers',
    detail: 'Everyone else: wallets delegating bond to a node somebody else runs'
  }
]);

/**
 * Splits the scoped bond into who it belongs to. Parts sum to the total.
 * One address can appear in more than one group's `addressCount`.
 */
export function buildBondSources(providers = []) {
  const totals = { operator: 0, 'probable-operator': 0, brune: 0, provider: 0 };
  const counts = { operator: 0, 'probable-operator': 0, brune: 0, provider: 0 };

  for (const bp of providers) {
    const bond = Number(bp?.scopedBondRune) || 0;
    if (bond <= 0) continue;
    if (bp.isBrune) {
      totals.brune += bond;
      counts.brune += 1;
      continue;
    }
    const own = Math.min(bond, Number(bp.ownOpScopedBondRune) || 0);
    const probable = Math.min(bond - own, Number(bp.highFeeNonOpScopedBondRune) || 0);
    const rest = bond - own - probable;
    totals.operator += own;
    totals['probable-operator'] += probable;
    totals.provider += rest;
    if (own > 0) counts.operator += 1;
    if (probable > 0) counts['probable-operator'] += 1;
    if (rest > bond * 1e-9) counts.provider += 1;
  }

  const totalRune = sum(Object.values(totals));
  return {
    totalRune,
    groups: BOND_SOURCE_GROUPS.map((group) => ({
      ...group,
      bondRune: totals[group.id],
      sharePct: pct(totals[group.id], totalRune),
      addressCount: counts[group.id]
    }))
  };
}

export const CONCENTRATION_MARKS = Object.freeze([
  { id: 'third', label: 'a third', fraction: 1 / 3 },
  { id: 'half', label: 'half', fraction: 1 / 2 },
  { id: 'two-thirds', label: 'two thirds', fraction: 2 / 3 }
]);

/**
 * Cumulative share of bond held by the largest N addresses, for every N.
 * With `excludeBrune` the contract is dropped from both the ranking and the total.
 */
export function buildConcentration(providers = [], { excludeBrune = false } = {}) {
  const bonds = providers
    .filter((bp) => !(excludeBrune && bp?.isBrune))
    .map((bp) => Number(bp?.scopedBondRune) || 0)
    .filter((bond) => bond > 0)
    .sort((a, b) => b - a);
  const totalRune = sum(bonds);

  let running = 0;
  const points = bonds.map((bond, index) => {
    running += bond;
    return { rank: index + 1, cumulativePct: pct(running, totalRune) };
  });

  const shareOfTop = (n) => (points.length ? points[Math.min(n, points.length) - 1].cumulativePct : 0);
  const marks = CONCENTRATION_MARKS.map((mark) => {
    // Tolerance keeps an exact third/half/two-thirds from slipping to the next rank.
    const point = points.find((p) => p.cumulativePct >= mark.fraction * 100 - 1e-9);
    return {
      ...mark,
      rank: point ? point.rank : null,
      cumulativePct: point ? point.cumulativePct : null
    };
  });

  const smallerHalfCount = Math.floor(points.length / 2);
  return {
    addressCount: points.length,
    totalRune,
    points,
    marks,
    top10Pct: shareOfTop(10),
    smallerHalfCount,
    smallerHalfPct: points.length ? 100 - shareOfTop(points.length - smallerHalfCount) : 0
  };
}

/**
 * Headline for the wallet-size table: how few large wallets hold how much.
 * `tiers` is `model.walletSizeTiers`; large means at least `largeMinRune`.
 */
export function summarizeWalletSizes(tiers = [], { largeMinRune = 1_000_000, smallMaxRune = 10_000 } = {}) {
  const large = tiers.filter((tier) => tier.min >= largeMinRune);
  const small = tiers.filter((tier) => tier.max <= smallMaxRune);
  const fold = (rows) => ({
    addressCount: sum(rows.map((tier) => tier.bpCount)),
    addressPct: sum(rows.map((tier) => tier.bpSharePct)),
    bondPct: sum(rows.map((tier) => tier.bondSharePct))
  });
  return {
    large: fold(large),
    small: fold(small),
    maxAddressPct: Math.max(0, ...tiers.map((tier) => tier.bpSharePct)),
    maxBondPct: Math.max(0, ...tiers.map((tier) => tier.bondSharePct))
  };
}
