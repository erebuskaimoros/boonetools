function toNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

export function hasBondHistoryValue(row) {
  return toNumber(row?.rune_stack) > 0 || toNumber(row?.user_bond) > 0;
}

export function isPoisonedBondHistoryRow(row) {
  return !hasBondHistoryValue(row);
}

export function normalizeBondNodeAddresses(nodeAddresses) {
  return [...new Set(
    (nodeAddresses || [])
      .map((address) => String(address || '').trim().toLowerCase())
      .filter((address) => address.startsWith('thor1'))
  )].sort();
}

export function matchesBondNodeSet(cachedNodeAddresses, targetNodeAddresses) {
  if (!Array.isArray(cachedNodeAddresses) || cachedNodeAddresses.length === 0) {
    return false;
  }

  const cached = normalizeBondNodeAddresses(cachedNodeAddresses);
  const target = normalizeBondNodeAddresses(targetNodeAddresses);
  return cached.length > 0
    && cached.length === target.length
    && cached.every((address, index) => address === target[index]);
}

/**
 * Determine whether a cached bond_history row is still valid for the target
 * node set. When the target set is authoritative (always true for `current`,
 * and true for `historical` once Midgard bond-action discovery is complete),
 * the row must match the exact node set (and pre-migration NULL rows are
 * refreshed once). When `historical` discovery is degraded, preserve cached
 * rows unless the partial target set already includes a node missing from the
 * row's recorded node set.
 */
export function isBondHistoryRowFreshForNodes(row, targetNodeAddresses, options = {}) {
  if (!row || row.user_bond == null) {
    return false;
  }

  const target = normalizeBondNodeAddresses(targetNodeAddresses);
  if (target.length === 0) {
    return false;
  }

  if (options.authoritative !== false) {
    return matchesBondNodeSet(row.node_addresses, target);
  }

  if (!Array.isArray(row.node_addresses) || row.node_addresses.length === 0) {
    return true;
  }

  const cachedSet = new Set(normalizeBondNodeAddresses(row.node_addresses));
  return target.every((address) => cachedSet.has(address));
}

export function calculateBondHistoryRow({
  bondAddress,
  nodePayloads,
  networkData,
  churnHeight,
  churnTimestamp,
  ratesJson = null
}) {
  let totalUserBond = 0;
  let totalUserBondOnly = 0;

  for (const nodeData of nodePayloads || []) {
    if (!nodeData) {
      continue;
    }

    const providers = nodeData?.bond_providers?.providers || [];
    const operatorFee = toNumber(nodeData?.bond_providers?.node_operator_fee) / 10000;
    const nodeCurrentAward = toNumber(nodeData?.current_award) * (1 - operatorFee);

    let userBond = 0;
    let nodeTotalBond = 0;
    for (const provider of providers) {
      const providerBond = toNumber(provider?.bond);
      if (provider?.bond_address === bondAddress) {
        userBond = providerBond;
      }
      nodeTotalBond += providerBond;
    }

    if (userBond > 0 && nodeTotalBond > 0) {
      totalUserBondOnly += userBond;
      totalUserBond += userBond + (userBond / nodeTotalBond) * nodeCurrentAward;
    }
  }

  return {
    churn_height: churnHeight,
    churn_timestamp: churnTimestamp,
    rune_stack: Math.round(totalUserBond),
    user_bond: Math.round(totalUserBondOnly),
    rune_price: toNumber(networkData?.rune_price_in_tor) / 1e8,
    rates_json: ratesJson
  };
}

export function isTransientHistoricalFetchError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  if (!message) {
    return false;
  }

  return (
    message.includes('(429)') ||
    message.includes('challenge response') ||
    message.includes('fetch failed') ||
    message.includes('timed out') ||
    message.includes('aborted') ||
    message.includes('econn') ||
    message.includes('socket hang up')
  );
}
