export function findMissingVoters(activeNodes, voteValues, nodeVotes) {
  const currentVoters = new Set(Array.isArray(nodeVotes)
    ? nodeVotes
        .filter((vote) => !vote?.vote_removed && vote?.vote_value != null)
        .map((vote) => vote?.node_address)
        .filter(Boolean)
    : (Array.isArray(voteValues) ? voteValues : [])
        .flatMap((value) => (Array.isArray(value?.nodes) ? value.nodes : []))
        .filter(Boolean));

  return (Array.isArray(activeNodes) ? activeNodes : [])
    .filter((node) => node?.node_address && !currentVoters.has(node.node_address));
}

export function groupActiveVotersByValue(activeNodes, voteValues, nodeVotes) {
  const active = (Array.isArray(activeNodes) ? activeNodes : [])
    .filter((node) => node?.node_address);
  const activeAddresses = new Set(active.map((node) => node.node_address));
  const stanceByNode = new Map();

  for (const value of Array.isArray(voteValues) ? voteValues : []) {
    if (value?.value == null) continue;
    for (const nodeAddress of Array.isArray(value.nodes) ? value.nodes : []) {
      if (activeAddresses.has(nodeAddress) && !stanceByNode.has(nodeAddress)) {
        stanceByNode.set(nodeAddress, String(value.value));
      }
    }
  }

  for (const vote of Array.isArray(nodeVotes) ? nodeVotes : []) {
    if (!activeAddresses.has(vote?.node_address)) continue;
    if (vote.vote_removed || vote.vote_value == null) {
      stanceByNode.delete(vote.node_address);
    } else {
      stanceByNode.set(vote.node_address, String(vote.vote_value));
    }
  }

  const votersByValue = new Map();
  for (const node of active) {
    const value = stanceByNode.get(node.node_address);
    if (value == null) continue;
    if (!votersByValue.has(value)) votersByValue.set(value, []);
    votersByValue.get(value).push(node);
  }

  const groups = [...votersByValue.entries()]
    .map(([value, voters]) => ({
      value,
      count: voters.length,
      voters,
      is_missing: false
    }))
    .sort((left, right) => (
      right.count - left.count || String(left.value).localeCompare(String(right.value))
    ));
  const missingVoters = active.filter((node) => !stanceByNode.has(node.node_address));

  if (missingVoters.length) {
    groups.push({
      value: null,
      count: missingVoters.length,
      voters: missingVoters,
      is_missing: true
    });
  }

  return groups;
}

/**
 * Collapse a stance group's voters by node operator (`operator_address`),
 * pinning operators with BP-bonded nodes first, then ordering largest
 * multi-node operators ahead of single-node operators.
 *
 * @param {Array<{ node_address?: string, operator_address?: string }>} voters
 * @param {Set<string> | null} [bondedNodeSet]
 */
export function groupVotersByOperator(voters, bondedNodeSet = null) {
  const bonded = bondedNodeSet instanceof Set && bondedNodeSet.size > 0 ? bondedNodeSet : null;
  const byOperator = new Map();

  for (const voter of Array.isArray(voters) ? voters : []) {
    if (!voter?.node_address) continue;
    const rawOp = String(voter.operator_address || '').trim();
    const key = (rawOp || String(voter.node_address)).toLowerCase();
    if (!byOperator.has(key)) {
      byOperator.set(key, {
        key,
        operator_address: rawOp,
        nodes: [],
        bondedCount: 0
      });
    }
    const entry = byOperator.get(key);
    const isBonded = Boolean(bonded?.has(String(voter.node_address).toLowerCase()));
    if (isBonded) entry.bondedCount += 1;
    entry.nodes.push(voter);
  }

  return [...byOperator.values()]
    .map((entry) => {
      const nodes = bonded && entry.bondedCount > 0 && entry.bondedCount < entry.nodes.length
        ? [
            ...entry.nodes.filter((v) => bonded.has(String(v.node_address || '').toLowerCase())),
            ...entry.nodes.filter((v) => !bonded.has(String(v.node_address || '').toLowerCase()))
          ]
        : entry.nodes;
      return {
        key: entry.key,
        operator_address: entry.operator_address,
        nodes,
        count: nodes.length,
        bondedCount: entry.bondedCount,
        hasBonded: entry.bondedCount > 0
      };
    })
    .sort((left, right) => (
      Number(right.hasBonded) - Number(left.hasBonded)
      || right.count - left.count
      || left.key.localeCompare(right.key)
    ));
}
