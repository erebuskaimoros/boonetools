const MAX_AGE_MS = 5 * 60 * 1000;

/**
 * THORNode /thorchain/nodes can include empty placeholder entries with
 * status "Unknown", empty node_address, zero bond/award, and no providers.
 */
export function isEmptyUnknownNode(node) {
  if (!node || typeof node !== 'object') return false;
  const providers = node.bond_providers?.providers;
  const hasNoProviders = providers === null || (Array.isArray(providers) && providers.length === 0);
  return node.node_address === ''
    && node.status === 'Unknown'
    && String(node.total_bond ?? '0') === '0'
    && String(node.current_award ?? '0') === '0'
    && hasNoProviders;
}

export function validateBondNodes(nodes) {
  if (!Array.isArray(nodes)) {
    throw new Error('Current bond data is unavailable. Please try again.');
  }
  const valid = [];
  for (const node of nodes) {
    if (isEmptyUnknownNode(node)) continue;
    const providers = node?.bond_providers?.providers;
    if (
      !node?.node_address
      || (providers !== null && !Array.isArray(providers))
      || (providers || []).some((provider) => (
        !provider?.bond_address || !/^\d+$/.test(String(provider.bond ?? ''))
      ))
    ) {
      throw new Error('Current bond data is unavailable. Please try again.');
    }
    valid.push(node);
  }
  if (nodes.length > 0 && valid.length === 0) {
    throw new Error('Current bond data is unavailable. Please try again.');
  }
  return valid;
}

export function selectReusableBondNode(nodes, address, meta = {}, nowMs = Date.now()) {
  const observed = Date.parse(meta?.fetched_at || '');
  if (!['fresh', 'cached'].includes(meta?.status) || !Number.isFinite(observed)
    || observed > nowMs || nowMs - observed > MAX_AGE_MS) return null;
  const node = (Array.isArray(nodes) ? nodes : []).find((row) => row.node_address === address);
  if (!node || !Array.isArray(node.bond_providers?.providers)
    || !/^\d+$/.test(String(node.bond_providers.node_operator_fee ?? ''))
    || !/^\d+$/.test(String(node.current_award ?? ''))) return null;
  return node;
}
