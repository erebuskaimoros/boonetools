const THOR_ADDRESS_REGEX = /^thor1[02-9ac-hj-np-z]{38}([02-9ac-hj-np-z]{20})?$/i;
const E8 = 1e8;

/**
 * Minimum bonded RUNE to treat a bond_providers entry as an active bond
 * (excludes 0-bond whitelisted slots and < 1 RUNE unbond dust).
 */
export const MIN_BOND_PROVIDER_FILTER_RUNE = 1;

function toPositiveNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

function shortSuffix(address) {
  const clean = String(address || '').trim();
  if (!clean) return '-';
  return `.${clean.slice(-4)}`;
}

function shortMiddle(address) {
  const clean = String(address || '').trim();
  if (clean.length <= 16) return clean;
  return `${clean.slice(0, 9)}…${clean.slice(-6)}`;
}

/**
 * Returns normalized lowercase THORChain address when `term` is a valid
 * Bech32 account (43 chars) or CosmWasm contract (63 chars) address, else `''`.
 */
export function isThorBondProviderAddress(term) {
  const trimmed = String(term ?? '').trim();
  if (!trimmed || !THOR_ADDRESS_REGEX.test(trimmed)) return '';
  return trimmed.toLowerCase();
}

/**
 * Resolve all THORChain nodes that a bond provider address is currently bonded
 * to (above `minBondRune`), ordered Active first then highest bond descending.
 *
 * Also reports whether `address` itself directly matches a known node or
 * operator address so direct node/operator searches never emit false
 * "no bonded nodes" banners.
 */
export function resolveBondProviderNodes(
  address,
  nodes = [],
  { minBondRune = MIN_BOND_PROVIDER_FILTER_RUNE } = {}
) {
  const bpAddress = isThorBondProviderAddress(address);
  if (!bpAddress) return null;

  const minRune = Number.isFinite(Number(minBondRune)) && Number(minBondRune) >= 0
    ? Number(minBondRune)
    : MIN_BOND_PROVIDER_FILTER_RUNE;

  let isDirectNode = false;
  let isDirectOperator = false;
  const matchedByNode = new Map();

  for (const raw of Array.isArray(nodes) ? nodes : []) {
    const nodeAddress = String(raw?.node_address || raw?.address || '').trim();
    if (!nodeAddress) continue;
    const nodeLower = nodeAddress.toLowerCase();
    const operatorAddress = String(raw?.node_operator_address || raw?.operator_address || '').trim();
    const operatorLower = operatorAddress.toLowerCase();
    const status = String(raw?.status || '').trim();

    if (nodeLower === bpAddress) isDirectNode = true;
    if (operatorLower === bpAddress) isDirectOperator = true;

    const providers = Array.isArray(raw?.bond_providers?.providers)
      ? raw.bond_providers.providers
      : [];

    let bondE8 = 0;
    if (providers.length > 0) {
      for (const provider of providers) {
        if (String(provider?.bond_address || '').trim().toLowerCase() !== bpAddress) continue;
        bondE8 += toPositiveNumber(provider?.bond);
      }
    } else if (operatorLower === bpAddress) {
      // Legacy pre-pooled nodes attribute total_bond directly to their operator.
      bondE8 = toPositiveNumber(raw?.total_bond);
    }

    const bondRune = bondE8 / E8;
    const meetsThreshold = minRune > 0 ? bondRune >= minRune : bondRune > 0;
    if (!meetsThreshold) continue;

    const existing = matchedByNode.get(nodeLower);
    if (existing) {
      existing.bondRune += bondRune;
    } else {
      matchedByNode.set(nodeLower, {
        nodeAddress,
        shortNode: shortSuffix(nodeAddress),
        operatorAddress,
        shortOperator: shortSuffix(operatorAddress),
        status,
        isActive: status.toLowerCase() === 'active',
        bondRune
      });
    }
  }

  const matchedNodes = [...matchedByNode.values()].sort((left, right) => {
    if (left.isActive !== right.isActive) return left.isActive ? -1 : 1;
    const leftStandby = left.status.toLowerCase() === 'standby';
    const rightStandby = right.status.toLowerCase() === 'standby';
    if (leftStandby !== rightStandby) return leftStandby ? -1 : 1;
    if (right.bondRune !== left.bondRune) return right.bondRune - left.bondRune;
    return left.nodeAddress.localeCompare(right.nodeAddress);
  });

  const activeCount = matchedNodes.filter((item) => item.isActive).length;
  const totalBondRune = matchedNodes.reduce((sum, item) => sum + item.bondRune, 0);

  return {
    bpAddress,
    shortBpAddress: shortMiddle(bpAddress),
    nodes: matchedNodes,
    nodeAddressSet: new Set(matchedNodes.map((item) => item.nodeAddress.toLowerCase())),
    activeCount,
    standbyCount: matchedNodes.length - activeCount,
    totalBondRune,
    isDirectNode,
    isDirectOperator
  };
}

/**
 * Filter By-Vote rows by text query and optional resolved bond provider match.
 * Takes the union of direct key/operator/node/type matches and bonded-node
 * matches so solo operators who bond to other nodes see all relevant votes.
 *
 * @param {any[]} rows
 * @param {{
 *   term?: string,
 *   category?: string,
 *   bpMatch?: any,
 *   matchesCategory?: (row: any, category: string) => boolean,
 *   getCategory?: (row: any) => string
 * }} [options]
 */
export function filterVoteRowsByQuery(
  rows,
  {
    term = '',
    category = 'all',
    bpMatch = null,
    matchesCategory = (_row, _category) => true,
    getCategory = (_row) => ''
  } = {}
) {
  const q = String(term ?? '').trim().toLowerCase();
  const bondedNodes = bpMatch?.nodeAddressSet instanceof Set && bpMatch.nodeAddressSet.size > 0
    ? bpMatch.nodeAddressSet
    : null;

  return (Array.isArray(rows) ? rows : []).filter((row) => {
    if (!matchesCategory(row, category)) return false;
    if (!q) return true;

    const values = Array.isArray(row?.values) ? row.values : [];
    const directMatch = (
      String(row?.mimir_key || row?.vote_key || '').toLowerCase().includes(q)
      || String(getCategory(row) || '').toLowerCase().includes(q)
      || String(row?.consensus_model || '').toLowerCase().includes(q)
      || String(row?.leader_value || '').toLowerCase().includes(q)
      || values.some((value) => (
        String(value?.value ?? '').toLowerCase().includes(q)
        || (value?.nodes || []).some((node) => String(node || '').toLowerCase().includes(q))
        || (value?.operators || []).some((operator) => String(operator || '').toLowerCase().includes(q))
      ))
    );
    if (directMatch) return true;
    if (!bondedNodes) return false;

    return values.some((value) => (
      (value?.nodes || []).some((node) => bondedNodes.has(String(node || '').toLowerCase()))
    ));
  });
}

/**
 * Filter By-Node rows by text query and optional resolved bond provider match.
 *
 * @param {any[]} rows
 * @param {{
 *   term?: string,
 *   category?: string,
 *   bpMatch?: any,
 *   matchesCategory?: (row: any, category: string) => boolean
 * }} [options]
 */
export function filterNodeRowsByQuery(
  rows,
  {
    term = '',
    category = 'all',
    bpMatch = null,
    matchesCategory = (_row, _category) => true
  } = {}
) {
  const q = String(term ?? '').trim().toLowerCase();
  const bondedNodes = bpMatch?.nodeAddressSet instanceof Set && bpMatch.nodeAddressSet.size > 0
    ? bpMatch.nodeAddressSet
    : null;

  return (Array.isArray(rows) ? rows : []).filter((row) => {
    if (!matchesCategory(row, category)) return false;
    if (!q) return true;

    const nodeLower = String(row?.node_address || '').toLowerCase();
    const directMatch = (
      nodeLower.includes(q)
      || String(row?.operator_address || '').toLowerCase().includes(q)
      || String(row?.node_status || '').toLowerCase().includes(q)
    );
    if (directMatch) return true;
    if (!bondedNodes) return false;

    return bondedNodes.has(nodeLower);
  });
}

/**
 * Summarize which vote value(s) a bond provider's bonded nodes hold on a given
 * By-Vote row, along with how many active bonded nodes have not voted on it.
 */
export function bondedStancesForVoteRow(row, bpMatch) {
  if (!bpMatch?.nodes?.length) {
    return { stances: [], votedActiveCount: 0, missingActiveCount: 0 };
  }

  const values = Array.isArray(row?.values) ? row.values : [];
  const stances = [];
  const votedNodeSet = new Set();

  for (const value of values) {
    const valueNodeSet = new Set(
      (Array.isArray(value?.nodes) ? value.nodes : []).map((node) => String(node || '').toLowerCase())
    );
    const matchingNodes = bpMatch.nodes.filter((item) => valueNodeSet.has(item.nodeAddress.toLowerCase()));
    if (matchingNodes.length === 0) continue;
    for (const item of matchingNodes) {
      votedNodeSet.add(item.nodeAddress.toLowerCase());
    }
    stances.push({
      value: String(value?.value ?? ''),
      nodes: matchingNodes
    });
  }

  const votedActiveCount = bpMatch.nodes.filter(
    (item) => item.isActive && votedNodeSet.has(item.nodeAddress.toLowerCase())
  ).length;
  const missingActiveCount = Math.max(0, bpMatch.activeCount - votedActiveCount);

  return { stances, votedActiveCount, missingActiveCount };
}

/**
 * Narrow an expanded vote's event history to the bond provider's bonded nodes
 * when `onlyBonded` is enabled and at least one bonded-node event is present
 * in the loaded history page.
 */
export function filterVoteHistoryForBondProvider(voteHistory, bpMatch, { onlyBonded = true } = {}) {
  const all = Array.isArray(voteHistory) ? voteHistory : [];
  const bondedNodes = bpMatch?.nodeAddressSet instanceof Set && bpMatch.nodeAddressSet.size > 0
    ? bpMatch.nodeAddressSet
    : null;

  if (!bondedNodes) {
    return { rows: all, bondedCount: 0, totalCount: all.length, filtered: false };
  }

  const bondedRows = all.filter((event) => bondedNodes.has(String(event?.node_address || '').toLowerCase()));
  if (onlyBonded && bondedRows.length > 0) {
    return {
      rows: bondedRows,
      bondedCount: bondedRows.length,
      totalCount: all.length,
      filtered: true
    };
  }

  return {
    rows: all,
    bondedCount: bondedRows.length,
    totalCount: all.length,
    filtered: false
  };
}
