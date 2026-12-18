/**
 * Pure THORChain Node Operators analytics model.
 *
 * Groups live validator nodes by `node_operator_address` from `/network-snapshot`,
 * enriched with:
 * - 2/3-consensus governance vote response times (economic Mimirs, ADRs, and
 *   scheduled version upgrades) via `shared/node-votes/consensus-response.js`
 * - Multi-churn slash-point history from `/nodeop-leaderboard`
 */

import {
  BRUNE_CONTRACT_ADDRESS,
  compareSemver,
  getOperatorCensorFlag,
  resolveGovernanceParams,
  shortAddress
} from '../nodes/model.js';
import {
  computeGini,
  computeHhi,
  countForThreshold,
  medianOf,
  shortMiddleAddress
} from '../bond-providers/model.js';
import {
  CONSENSUS_RESPONSE_METHODOLOGY_VERSION,
  DEFAULT_SUPERMAJORITY_MIN_NODES,
  buildConsensusVoteResponse,
  formatVoteResponseDuration
} from '../../../shared/node-votes/consensus-response.js';
import {
  resolveLatestChurnAnchor,
  resolveObservedBlockTimeSeconds
} from '../../../shared/thorchain-block-time.js';

export { formatVoteResponseDuration };

export const OPERATOR_BP_DUST_THRESHOLD_RUNE = 10;
const OPERATOR_BP_DUST_THRESHOLD_E8 = OPERATOR_BP_DUST_THRESHOLD_RUNE * 1e8;

export const OPERATOR_SCOPES = Object.freeze([
  { id: 'active', label: 'ACTIVE NODES' },
  { id: 'all', label: 'ALL BONDED' }
]);

export const OPERATOR_QUICK_FILTERS = Object.freeze([
  { id: 'all', label: 'ALL' },
  { id: 'multi-node', label: 'MULTI-NODE (2+)' },
  { id: 'self-bonded', label: 'OWN BOND ≥50%' },
  { id: 'low-own-bond', label: 'OWN BOND <1%' },
  { id: 'high-fee', label: 'FEE ≥20%' },
  { id: 'runebond', label: 'RUNEBOND' },
  { id: 'low-slash', label: 'LOW SLASH (≤MED)' },
  { id: 'high-slash', label: 'HIGH SLASH' },
  { id: 'fast-voters', label: 'FAST VOTERS (MED ≤12H)' },
  { id: 'no-votes', label: 'NO 2/3 VOTES' }
]);

export const FLEET_SIZE_COHORTS = Object.freeze([
  { id: 'solo', label: '1 Node (Solo)', min: 1, max: 1 },
  { id: 'pair', label: '2 Nodes', min: 2, max: 2 },
  { id: 'mid', label: '3 – 5 Nodes', min: 3, max: 5 },
  { id: 'large', label: '6+ Nodes (Fleet)', min: 6, max: Infinity }
]);

export const OWN_BOND_TIERS = Object.freeze([
  { id: 'zero', label: '0% (No Own Bond)', match: (pct) => pct <= 0.001 },
  { id: 'dust', label: '< 1% (Hot Wallet)', match: (pct) => pct > 0.001 && pct < 1 },
  { id: 'minor', label: '1% – 25%', match: (pct) => pct >= 1 && pct < 25 },
  { id: 'shared', label: '25% – 99%', match: (pct) => pct >= 25 && pct < 99.9 },
  { id: 'self', label: '≥ 99.9% (Self-Bonded)', match: (pct) => pct >= 99.9 }
]);

export const VOTE_SPEED_TIERS = Object.freeze([
  { id: 'fast', label: '≤ 12h (Fast)', match: (ms) => ms != null && ms <= 12 * 3_600_000 },
  { id: 'day', label: '12h – 24h', match: (ms) => ms != null && ms > 12 * 3_600_000 && ms <= 24 * 3_600_000 },
  { id: 'two-days', label: '1d – 3d', match: (ms) => ms != null && ms > 24 * 3_600_000 && ms <= 72 * 3_600_000 },
  { id: 'slow', label: '> 3d (Slow)', match: (ms) => ms != null && ms > 72 * 3_600_000 },
  { id: 'none', label: 'No 2/3 Votes', match: (ms) => ms == null }
]);

function toNonNegInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function e8ToRune(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num / 1e8 : 0;
}

function safeDiv(num, den, fallback = 0) {
  return den > 0 ? num / den : fallback;
}

function resolveSnapshotHeight(snapshot) {
  const candidates = [
    snapshot?.height,
    snapshot?.current_height,
    snapshot?.thorchain_height,
    snapshot?.field_meta?.lastblock?.observed_source_height
  ];
  const lastblocks = Array.isArray(snapshot?.lastblock) ? snapshot.lastblock : [];
  for (const row of lastblocks) {
    if (row?.thorchain) candidates.push(row.thorchain);
  }
  return candidates.reduce((best, value) => Math.max(best, toNonNegInt(value)), 0);
}

function resolveHighestActiveVersion(nodes) {
  let highest = '0.0.0';
  for (const node of nodes) {
    if (node.isActive && node.version && compareSemver(node.version, highest) > 0) {
      highest = node.version;
    }
  }
  return highest;
}

function normalizeOperatorNodes(rawNodes = [], {
  bruneContract = BRUNE_CONTRACT_ADDRESS,
  minBondRune = 300_000,
  currentHeight = 0,
  secondsPerBlock = 6,
  runebondByNode = new Map()
} = {}) {
  const normalized = [];

  for (const raw of Array.isArray(rawNodes) ? rawNodes : []) {
    const nodeAddress = String(raw?.node_address || '').trim();
    const status = String(raw?.status || 'Unknown').trim();
    const totalBondE8 = toNonNegInt(raw?.total_bond);
    if (!nodeAddress || (status.toLowerCase() === 'unknown' && totalBondE8 === 0)) continue;

    const operatorAddress = String(raw?.node_operator_address || '').trim();
    if (!operatorAddress) continue;

    const feeBps = toNonNegInt(raw?.bond_providers?.node_operator_fee);
    const currentAwardRune = e8ToRune(raw?.current_award);
    const slashPoints = toNonNegInt(raw?.slash_points);
    const preflightStatus = String(raw?.preflight_status?.status || '').trim();
    const version = String(raw?.version || '0.0.0').trim();
    const jailReleaseHeight = toNonNegInt(raw?.jail?.release_height);
    const isJailed = jailReleaseHeight > 0 && (currentHeight <= 0 || jailReleaseHeight > currentHeight);
    const jailReason = String(raw?.jail?.reason || '').trim();
    const requestedToLeave = Boolean(raw?.requested_to_leave);
    const forcedToLeave = Boolean(raw?.forced_to_leave);
    const rawProviders = Array.isArray(raw?.bond_providers?.providers) ? raw.bond_providers.providers : [];

    const providers = [];
    if (rawProviders.length === 0 && totalBondE8 > 0) {
      providers.push({
        bondAddress: operatorAddress,
        bondE8: totalBondE8,
        bondRune: totalBondE8 / 1e8,
        isOwnOperator: true,
        isBrune: operatorAddress === bruneContract
      });
    } else {
      for (const p of rawProviders) {
        const addr = String(p?.bond_address || '').trim();
        if (!addr) continue;
        const bondE8 = toNonNegInt(p?.bond);
        providers.push({
          bondAddress: addr,
          bondE8,
          bondRune: bondE8 / 1e8,
          isOwnOperator: addr === operatorAddress,
          isBrune: addr === bruneContract
        });
      }
    }

    const fundedProviders = providers.filter((p) => p.bondE8 > 0);
    // Exclude external dust (< 10 RUNE) from BP counts; always count the operator address.
    const countedProviders = providers.filter((p) => p.isOwnOperator || p.bondE8 >= OPERATOR_BP_DUST_THRESHOLD_E8);
    const dustProviders = providers.filter((p) => !p.isOwnOperator && p.bondE8 > 0 && p.bondE8 < OPERATOR_BP_DUST_THRESHOLD_E8);
    const whitelistedZeroCount = providers.filter((p) => !p.isOwnOperator && p.bondE8 === 0).length;
    const providerSumE8 = fundedProviders.reduce((sum, p) => sum + p.bondE8, 0);
    const effectiveTotalBondE8 = providerSumE8 > 0 ? providerSumE8 : totalBondE8;
    const totalBondRune = effectiveTotalBondE8 / 1e8;

    const ownBondE8 = fundedProviders
      .filter((p) => p.isOwnOperator)
      .reduce((sum, p) => sum + p.bondE8, 0);
    const ownBondRune = ownBondE8 / 1e8;
    const bruneBondRune = fundedProviders
      .filter((p) => p.isBrune)
      .reduce((sum, p) => sum + p.bondRune, 0);

    const feeFraction = Math.min(1, feeBps / 10_000);
    const operatorFeeAwardRune = currentAwardRune * feeFraction;
    const remainingAwardRune = Math.max(0, currentAwardRune - operatorFeeAwardRune);
    const operatorOwnProRataAwardRune = effectiveTotalBondE8 > 0
      ? remainingAwardRune * (ownBondE8 / effectiveTotalBondE8)
      : 0;

    const statusLower = status.toLowerCase();
    const isActive = statusLower === 'active';
    const isStandby = statusLower === 'standby';
    const isReadyStandby = isStandby && preflightStatus.toLowerCase() === 'ready' && totalBondRune >= minBondRune;

    const activeBlockHeight = toNonNegInt(raw?.active_block_height);
    const statusSince = toNonNegInt(raw?.status_since);
    const ageBlocks = isActive && activeBlockHeight > 0 && currentHeight >= activeBlockHeight
      ? currentHeight - activeBlockHeight
      : 0;
    const ageDays = (ageBlocks * secondsPerBlock) / 86_400;

    const rbRaw = runebondByNode.get(nodeAddress) || null;
    const runebond = rbRaw
      ? {
        available: true,
        name: String(rbRaw.name || '').trim(),
        minRune: e8ToRune(rbRaw.min_rune ?? rbRaw.minRune),
        capacityRune: e8ToRune(rbRaw.max_rune ?? rbRaw.maxRune),
        description: String(rbRaw.description || '').trim(),
        url: `https://app.runebond.com/nodes/${nodeAddress}`
      }
      : null;

    normalized.push({
      nodeAddress,
      shortNode: shortAddress(nodeAddress),
      operatorAddress,
      shortOperator: shortAddress(operatorAddress),
      status,
      statusLower,
      isActive,
      isStandby,
      isReadyStandby,
      preflightStatus,
      version,
      activeBlockHeight,
      statusSince,
      ageBlocks,
      ageDays,
      slashPoints,
      isJailed,
      jailReleaseHeight,
      jailReason,
      requestedToLeave,
      forcedToLeave,
      isLeaving: requestedToLeave || forcedToLeave,
      totalBondE8: effectiveTotalBondE8,
      totalBondRune,
      ownBondE8,
      ownBondRune,
      ownBondPct: effectiveTotalBondE8 > 0 ? (ownBondE8 / effectiveTotalBondE8) * 100 : 0,
      bruneBondRune,
      feeBps,
      feePct: feeBps / 100,
      isHighFee: feeBps >= 9999,
      currentAwardRune,
      operatorFeeAwardRune,
      operatorOwnProRataAwardRune,
      fundedProviders,
      countedProviders,
      dustProviders,
      fundedBpCount: countedProviders.length,
      externalBpCount: countedProviders.filter((p) => !p.isOwnOperator).length,
      dustBpCount: dustProviders.length,
      whitelistedZeroCount,
      runebond
    });
  }

  return normalized;
}

/**
 * Resolve 2/3-consensus vote response data from either a precomputed v2 backend
 * `consensus_response` object or a legacy `/node-votes` payload.
 */
function resolveConsensusVoteResponse({ consensusResponse, legacyVotes, rawNodes, nowMs }) {
  if (
    consensusResponse
    && typeof consensusResponse === 'object'
    && consensusResponse.by_operator
    && Number(consensusResponse.methodology_version) >= CONSENSUS_RESPONSE_METHODOLOGY_VERSION
  ) {
    return consensusResponse;
  }
  if (legacyVotes && Array.isArray(legacyVotes.by_vote)) {
    return buildConsensusVoteResponse({
      byVote: legacyVotes.by_vote,
      nodes: Array.isArray(rawNodes) ? rawNodes : [],
      minNodes: DEFAULT_SUPERMAJORITY_MIN_NODES,
      nowMs
    });
  }
  if (consensusResponse && typeof consensusResponse === 'object' && consensusResponse.by_operator) {
    return consensusResponse;
  }
  return null;
}

const GENERIC_RUNEBOND_LABEL = /^(?:node|\?)$/i;

/**
 * Derive a concise operator display name from an operator's RUNEBond-listed
 * nodes. Collapses numbered node suffixes that share one prefix (e.g.
 * "Coin Phoenix Node 1..4" -> "Coin Phoenix Node") and joins distinct names
 * (e.g. "Berkana / Uruz").
 */
export function deriveRunebondOperatorName(nodes = []) {
  const uniqueNames = [];
  const seen = new Set();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const raw = String(node?.runebond?.name || '').trim().replace(/\s+/g, ' ');
    if (!raw || GENERIC_RUNEBOND_LABEL.test(raw)) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueNames.push(raw);
  }
  if (uniqueNames.length === 0) return '';
  if (uniqueNames.length === 1) return uniqueNames[0];

  const stripped = uniqueNames.map((name) => name.replace(/\s*(?:#|\bno\.?\s*)?\d+\s*$/i, '').trim());
  const baseKeys = new Set(stripped.map((s) => s.toLowerCase()).filter(Boolean));
  if (baseKeys.size === 1 && stripped[0].length >= 2) {
    return stripped[0];
  }

  if (uniqueNames.length <= 2) return uniqueNames.join(' / ');
  return `${uniqueNames.slice(0, 2).join(' / ')} +${uniqueNames.length - 2}`;
}

/**
 * Extract active operational Mimir votes for the current churn from the live
 * `node-votes-summary` (or legacy `/node-votes`) payload. THORNode purges all
 * operational node Mimirs at every churn (`PurgeOperationalNodeMimirs`), so any
 * live active node-mimir stance on an operational key belongs to the current churn.
 */
function extractCurrentChurnOperationalVotes(votesSummary, legacyVotes) {
  const source = Array.isArray(votesSummary?.by_vote)
    ? votesSummary
    : (Array.isArray(legacyVotes?.by_vote) ? legacyVotes : null);
  if (!source) {
    return { available: false, rows: [] };
  }
  if (source.chain_state && source.chain_state.complete === false) {
    return { available: false, rows: [] };
  }

  const rows = [];
  for (const group of source.by_vote) {
    const category = String(group?.vote_category || group?.mimir_category || '').toLowerCase();
    if (category !== 'operational') continue;
    if (group?.current_vote_source && group.current_vote_source !== 'thornode-active-node-mimir') {
      continue;
    }
    const values = Array.isArray(group?.values) ? group.values : [];
    if (values.length === 0) continue;

    const mimirKey = String(group?.mimir_key || group?.vote_key || '').trim().toUpperCase();
    if (!mimirKey) continue;
    const threshold = Math.max(1, Math.trunc(Number(group?.consensus_threshold) || 3));
    const currentValue = group?.current_value !== undefined && group?.current_value !== null && group?.current_value !== ''
      ? String(group.current_value)
      : null;
    const consensusReady = Boolean(group?.consensus_ready);
    const latestVoteAt = group?.latest_vote_at || null;
    const latestHeight = toNonNegInt(group?.latest_height);

    for (const valEntry of values) {
      const voteValue = String(valEntry?.value ?? '').trim();
      if (!voteValue) continue;
      const numeric = Number(voteValue);
      if (Number.isFinite(numeric) && numeric < 0) continue;
      const nodes = Array.isArray(valEntry?.nodes)
        ? [...new Set(valEntry.nodes.map((addr) => String(addr || '').trim()).filter(Boolean))]
        : [];
      if (nodes.length === 0) continue;
      const networkCount = Math.max(nodes.length, toNonNegInt(valEntry?.count));
      const isActiveValue = currentValue !== null
        ? String(currentValue) === voteValue
        : Boolean(valEntry?.is_active);
      const votesToConsensus = Number.isFinite(Number(valEntry?.votes_to_consensus))
        ? Math.max(0, Math.trunc(Number(valEntry.votes_to_consensus)))
        : Math.max(0, threshold - networkCount);

      rows.push({
        mimirKey,
        voteValue,
        nodes,
        networkCount,
        threshold,
        votesToConsensus,
        currentValue,
        isActiveValue,
        consensusReady,
        latestVoteAt,
        latestHeight
      });
    }
  }

  return { available: true, rows };
}

function buildOperatorOperationalVotes(opAllNodes, operationalEntries = []) {
  if (!operationalEntries.length || !opAllNodes.length) {
    return { rows: [], keyCount: 0, nodeVoteCount: 0 };
  }
  const nodeByAddress = new Map();
  for (const node of opAllNodes) {
    nodeByAddress.set(node.nodeAddress, node);
  }

  const matched = [];
  const keyValues = new Map();
  let nodeVoteCount = 0;

  for (const entry of operationalEntries) {
    const opNodes = [];
    for (const addr of entry.nodes) {
      const found = nodeByAddress.get(addr);
      if (found) {
        opNodes.push({
          nodeAddress: found.nodeAddress,
          shortNode: found.shortNode,
          isActive: found.isActive
        });
      }
    }
    if (opNodes.length === 0) continue;
    opNodes.sort((a, b) => a.shortNode.localeCompare(b.shortNode));
    nodeVoteCount += opNodes.length;
    if (!keyValues.has(entry.mimirKey)) keyValues.set(entry.mimirKey, new Set());
    keyValues.get(entry.mimirKey).add(entry.voteValue);

    matched.push({
      id: `${entry.mimirKey}:${entry.voteValue}`,
      mimirKey: entry.mimirKey,
      voteValue: entry.voteValue,
      opNodes,
      opNodeCount: opNodes.length,
      networkCount: entry.networkCount,
      threshold: entry.threshold,
      votesToConsensus: entry.votesToConsensus,
      currentValue: entry.currentValue,
      isActiveValue: entry.isActiveValue,
      consensusReady: entry.consensusReady,
      latestVoteAt: entry.latestVoteAt,
      latestHeight: entry.latestHeight
    });
  }

  const rows = matched
    .map((row) => ({
      ...row,
      isSplit: (keyValues.get(row.mimirKey)?.size || 0) > 1
    }))
    .sort((a, b) => {
      const aTime = Date.parse(a.latestVoteAt || '') || 0;
      const bTime = Date.parse(b.latestVoteAt || '') || 0;
      if (a.mimirKey !== b.mimirKey) {
        if (bTime !== aTime) return bTime - aTime;
        return a.mimirKey.localeCompare(b.mimirKey);
      }
      if (a.isActiveValue !== b.isActiveValue) return a.isActiveValue ? -1 : 1;
      if (b.opNodeCount !== a.opNodeCount) return b.opNodeCount - a.opNodeCount;
      if (b.networkCount !== a.networkCount) return b.networkCount - a.networkCount;
      return a.voteValue.localeCompare(b.voteValue);
    });

  return {
    rows,
    keyCount: keyValues.size,
    nodeVoteCount
  };
}

/**
 * Build the complete live Operators dashboard model.
 */
export function buildOperatorsModel(snapshot = {}, {
  scope = 'active',
  votesSummary = null,
  consensusResponse = null,
  legacyVotes = null,
  leaderboard = null,
  liveHeight = 0,
  nowMs = Date.now()
} = {}) {
  const governance = resolveGovernanceParams(snapshot?.mimir, snapshot?.constants);
  const bruneContract = String(snapshot?.brune_nodes?.contract || BRUNE_CONTRACT_ADDRESS).trim() || BRUNE_CONTRACT_ADDRESS;
  const runePriceUsd = e8ToRune(snapshot?.network?.rune_price_in_tor);
  const snapshotHeight = resolveSnapshotHeight(snapshot);
  const currentHeight = Math.max(snapshotHeight, toNonNegInt(liveHeight));

  const runebondByNode = new Map();
  for (const entry of Array.isArray(snapshot?.runebond_nodes) ? snapshot.runebond_nodes : []) {
    const addr = String(entry?.node_address || '').trim();
    if (addr) runebondByNode.set(addr, entry);
  }

  const snapshotTimeMs = Date.parse(snapshot?.as_of || snapshot?.source_updated_at || '') || nowMs;
  const { lastChurnHeight, lastChurnTimestampMs } = resolveLatestChurnAnchor(snapshot?.churns);
  const secondsPerBlock = resolveObservedBlockTimeSeconds({
    currentHeight,
    anchorTimeMs: snapshotTimeMs,
    lastChurnHeight,
    lastChurnTimestampMs
  });

  const allNodes = normalizeOperatorNodes(snapshot?.nodes, {
    bruneContract,
    minBondRune: governance.minimumBondRune,
    currentHeight,
    secondsPerBlock,
    runebondByNode
  });
  const highestActiveVersion = resolveHighestActiveVersion(allNodes);

  const voteStats = resolveConsensusVoteResponse({
    consensusResponse,
    legacyVotes,
    rawNodes: snapshot?.nodes,
    nowMs
  });
  const operationalVoteData = extractCurrentChurnOperationalVotes(votesSummary, legacyVotes);
  const resolvedLastChurnHeight = lastChurnHeight
    || toNonNegInt(votesSummary?.chain_state?.last_churn_height);
  const voteProposalsCatalog = Array.isArray(voteStats?.proposals) ? voteStats.proposals : [];
  const trackedProposalCount = Number(voteStats?.tracked_proposals) || voteProposalsCatalog.length;
  const voteBreakdown = {
    upgrade: 0,
    adr: 0,
    economic: 0,
    version: 0,
    ...(voteStats?.breakdown || {})
  };

  const leaderboardByNode = new Map();
  for (const row of Array.isArray(leaderboard?.rows) ? leaderboard.rows : []) {
    const addr = String(row?.node_address || '').trim();
    if (addr) leaderboardByNode.set(addr, row);
  }

  // Track cross-operator bond (if an operator address also bonds on *another* operator's node).
  const crossOpBondByAddr = new Map();
  for (const node of allNodes) {
    if (scope === 'active' && !node.isActive) continue;
    for (const p of node.fundedProviders) {
      if (!p.isOwnOperator) {
        crossOpBondByAddr.set(p.bondAddress, (crossOpBondByAddr.get(p.bondAddress) || 0) + p.bondRune);
      }
    }
  }

  // Group all nodes by operator address.
  const operatorMap = new Map();
  for (const node of allNodes) {
    if (!operatorMap.has(node.operatorAddress)) operatorMap.set(node.operatorAddress, []);
    operatorMap.get(node.operatorAddress).push(node);
  }

  const scopedAllNodes = scope === 'all' ? allNodes : allNodes.filter((n) => n.isActive);
  const totalScopedBondRune = scopedAllNodes.reduce((s, n) => s + n.totalBondRune, 0);
  const totalScopedOwnBondRune = scopedAllNodes.reduce((s, n) => s + n.ownBondRune, 0);
  const totalScopedSlashPoints = scopedAllNodes.reduce((s, n) => s + n.slashPoints, 0);

  // Build raw operator rows before computing network median slash / ranks.
  const rawOperators = [];

  for (const [operatorAddress, opAllNodes] of operatorMap.entries()) {
    const activeNodes = opAllNodes.filter((n) => n.isActive);
    const standbyNodes = opAllNodes.filter((n) => n.isStandby);
    const readyStandbyNodes = opAllNodes.filter((n) => n.isReadyStandby);
    const otherNodes = opAllNodes.filter((n) => !n.isActive && !n.isStandby);
    const scopedNodes = scope === 'all' ? opAllNodes : activeNodes;

    if (scopedNodes.length === 0) continue;
    const scopedBondRune = scopedNodes.reduce((s, n) => s + n.totalBondRune, 0);
    if (scope === 'all' && scopedBondRune <= 0) continue;

    const ownBondRune = scopedNodes.reduce((s, n) => s + n.ownBondRune, 0);
    const externalBondRune = Math.max(0, scopedBondRune - ownBondRune);
    const standbyBondRune = standbyNodes.reduce((s, n) => s + n.totalBondRune, 0);
    const crossOpBondRune = crossOpBondByAddr.get(operatorAddress) || 0;
    const bruneBondRune = scopedNodes.reduce((s, n) => s + n.bruneBondRune, 0);
    const runebondScopedNodes = scopedNodes.filter((n) => n.runebond?.available);
    const runebondAllNodes = opAllNodes.filter((n) => n.runebond?.available);
    const runebondCapacityRune = runebondScopedNodes.reduce((s, n) => s + (n.runebond?.capacityRune || 0), 0);
    const runebondName = runebondScopedNodes.length > 0
      ? (deriveRunebondOperatorName(runebondScopedNodes) || deriveRunebondOperatorName(runebondAllNodes))
      : '';

    const uniqueBpSet = new Set();
    const uniqueExtBpSet = new Set();
    const uniqueDustBpSet = new Set();
    let totalFundedPositions = 0;
    let dustPositionsCount = 0;
    let whitelistedZeroCount = 0;
    let maxNodeBps = 0;
    let feeWeightedNum = 0;
    let estFeeCutRune = 0;
    let estOwnProRataRune = 0;
    let totalSlashPoints = 0;
    let maxNodeSlashPoints = 0;
    let minNodeSlashPoints = Infinity;
    let jailedCount = 0;
    let leavingCount = 0;
    let outdatedVersionCount = 0;
    let highFeeNodeCount = 0;
    let lbAvgSum = 0;
    let lbNodeCount = 0;
    const versionSet = new Set();

    const enrichedNodes = [...opAllNodes]
      .sort((a, b) => Number(b.isActive) - Number(a.isActive) || b.totalBondRune - a.totalBondRune)
      .map((n) => {
        const lb = leaderboardByNode.get(n.nodeAddress) || null;
        const nodeVote = voteStats?.by_node?.[n.nodeAddress] || null;
        const isOutdated = n.isActive && highestActiveVersion !== '0.0.0'
          && compareSemver(n.version, highestActiveVersion) < 0;
        return {
          ...n,
          isOutdated,
          leaderboardAvgPerChurn: lb ? Number(lb.avg_per_churn) : null,
          leaderboardParticipation: lb ? Number(lb.participation) : 0,
          voteAvgResponseMs: nodeVote?.avg_response_ms ?? null,
          voteMedianResponseMs: nodeVote?.median_response_ms ?? null,
          votedProposals: nodeVote?.voted_proposals ?? 0,
          missedProposals: nodeVote?.missed_proposals ?? 0,
          eligibleProposals: nodeVote?.eligible_proposals ?? (nodeVote?.voted_proposals ?? 0)
        };
      });

    // Always count the operator's own address in uniqueBpCount.
    if (operatorAddress) uniqueBpSet.add(operatorAddress);

    for (const n of scopedNodes) {
      totalFundedPositions += n.fundedBpCount;
      dustPositionsCount += n.dustBpCount;
      whitelistedZeroCount += n.whitelistedZeroCount;
      if (n.fundedBpCount > maxNodeBps) maxNodeBps = n.fundedBpCount;
      for (const p of n.countedProviders) {
        uniqueBpSet.add(p.bondAddress);
        if (!p.isOwnOperator) uniqueExtBpSet.add(p.bondAddress);
      }
      for (const p of n.dustProviders) {
        uniqueDustBpSet.add(p.bondAddress);
      }
      feeWeightedNum += n.totalBondRune * n.feePct;
      estFeeCutRune += n.operatorFeeAwardRune;
      estOwnProRataRune += n.operatorOwnProRataAwardRune;
      totalSlashPoints += n.slashPoints;
      if (n.slashPoints > maxNodeSlashPoints) maxNodeSlashPoints = n.slashPoints;
      if (n.slashPoints < minNodeSlashPoints) minNodeSlashPoints = n.slashPoints;
      if (n.isJailed) jailedCount += 1;
      if (n.isLeaving) leavingCount += 1;
      if (n.isHighFee) highFeeNodeCount += 1;
      if (n.version && n.version !== '0.0.0') versionSet.add(n.version);
      if (n.isActive && highestActiveVersion !== '0.0.0' && compareSemver(n.version, highestActiveVersion) < 0) {
        outdatedVersionCount += 1;
      }
      const lb = leaderboardByNode.get(n.nodeAddress);
      if (lb && Number.isFinite(Number(lb.avg_per_churn))) {
        lbAvgSum += Number(lb.avg_per_churn);
        lbNodeCount += 1;
      }
    }

    const avgSlashPerNode = safeDiv(totalSlashPoints, scopedNodes.length);
    const opVote = voteStats?.by_operator?.[operatorAddress] || null;
    const opProposalsMap = opVote?.proposals || {};
    const voteProposals = voteProposalsCatalog.map((prop) => {
      const resp = opProposalsMap[prop.id] || null;
      const status = resp?.status || (resp?.voted_at ? 'voted' : 'not-active');
      const eligible = resp?.eligible ?? (status === 'voted' || status === 'missed');
      const nodesVoted = resp ? (resp.nodes_voted || 0) : 0;
      const explicitEligible = resp && Number.isFinite(Number(resp.nodes_eligible))
        ? Math.max(0, Math.trunc(Number(resp.nodes_eligible)))
        : null;
      let nodesEligible = explicitEligible;
      if (nodesEligible === null) {
        if (status === 'not-active' && nodesVoted === 0) {
          nodesEligible = 0;
        } else {
          const proposalHeight = toNonNegInt(prop?.first_vote_height);
          const activeAtLaunch = activeNodes.filter((n) => (
            proposalHeight <= 0
            || n.activeBlockHeight <= 0
            || n.activeBlockHeight <= proposalHeight
          )).length;
          nodesEligible = Math.max(activeAtLaunch, nodesVoted);
        }
      }
      return {
        ...prop,
        status,
        eligible,
        voted: status === 'voted' || status === 'pre-active-voted',
        missed: status === 'missed',
        delayMs: resp ? (resp.delay_ms ?? null) : null,
        penaltyMs: resp ? (resp.penalty_ms ?? null) : null,
        nodesVoted,
        nodesEligible,
        votedAt: resp ? (resp.voted_at || null) : null,
        voteValue: resp ? (resp.vote_value || null) : null
      };
    });

    const votedProposalCount = opVote?.voted_proposals ?? 0;
    const missedProposalCount = opVote?.missed_proposals ?? 0;
    const eligibleProposalCount = opVote?.eligible_proposals ?? (votedProposalCount + missedProposalCount);
    const operationalVotes = buildOperatorOperationalVotes(opAllNodes, operationalVoteData.rows);

    for (const addr of uniqueBpSet) uniqueDustBpSet.delete(addr);

    rawOperators.push({
      operatorAddress,
      shortOperator: shortAddress(operatorAddress),
      midOperator: shortMiddleAddress(operatorAddress),
      censorFlag: getOperatorCensorFlag(operatorAddress),
      scopedNodeCount: scopedNodes.length,
      activeNodeCount: activeNodes.length,
      standbyNodeCount: standbyNodes.length,
      readyStandbyNodeCount: readyStandbyNodes.length,
      otherNodeCount: otherNodes.length,
      totalNodeCount: opAllNodes.length,
      uniqueBpCount: uniqueBpSet.size,
      uniqueExternalBpCount: uniqueExtBpSet.size,
      uniqueDustBpCount: uniqueDustBpSet.size,
      totalFundedPositions,
      dustPositionsCount,
      whitelistedZeroCount,
      maxNodeBps,
      hasBrune: bruneBondRune > 0,
      bruneBondRune,
      hasRunebond: runebondScopedNodes.length > 0,
      runebondName,
      runebondNodeCount: runebondScopedNodes.length,
      totalRunebondNodeCount: runebondAllNodes.length,
      runebondCapacityRune,
      scopedBondRune,
      scopedBondUsd: scopedBondRune * runePriceUsd,
      sharePct: safeDiv(scopedBondRune, totalScopedBondRune) * 100,
      ownBondRune,
      ownBondUsd: ownBondRune * runePriceUsd,
      ownBondPct: safeDiv(ownBondRune, scopedBondRune) * 100,
      externalBondRune,
      standbyBondRune,
      crossOpBondRune,
      wAvgFeePct: safeDiv(feeWeightedNum, scopedBondRune),
      isHighFeeFleet: highFeeNodeCount === scopedNodes.length && scopedNodes.length > 0,
      estFeeCutRune,
      estOwnProRataRune,
      estTotalOpAwardRune: estFeeCutRune + estOwnProRataRune,
      estTotalOpAwardUsd: (estFeeCutRune + estOwnProRataRune) * runePriceUsd,
      totalSlashPoints,
      avgSlashPerNode,
      maxNodeSlashPoints,
      minNodeSlashPoints: Number.isFinite(minNodeSlashPoints) ? minNodeSlashPoints : 0,
      leaderboardAvgPerChurn: lbNodeCount > 0 ? lbAvgSum / lbNodeCount : null,
      jailedCount,
      leavingCount,
      outdatedVersionCount,
      versions: [...versionSet].sort((a, b) => compareSemver(b, a)),
      voteAvgResponseMs: opVote?.avg_response_ms ?? null,
      voteMedianResponseMs: opVote?.median_response_ms ?? null,
      voteVotedOnlyAvgMs: opVote?.voted_only_avg_ms ?? null,
      votedProposalCount,
      missedProposalCount,
      eligibleProposalCount,
      trackedProposalCount,
      voteParticipationPct: opVote?.participation_pct ?? (eligibleProposalCount > 0 ? (votedProposalCount / eligibleProposalCount) * 100 : 0),
      voteBySubtype: {
        upgrade: { count: 0, missed: 0, eligible: 0, avg_ms: null, median_ms: null },
        adr: { count: 0, missed: 0, eligible: 0, avg_ms: null, median_ms: null },
        economic: { count: 0, missed: 0, eligible: 0, avg_ms: null, median_ms: null },
        version: { count: 0, missed: 0, eligible: 0, avg_ms: null, median_ms: null },
        ...(opVote?.by_subtype || {})
      },
      voteProposals,
      operationalVotes: operationalVotes.rows,
      operationalVoteKeyCount: operationalVotes.keyCount,
      operationalVoteNodeCount: operationalVotes.nodeVoteCount,
      nodes: enrichedNodes
    });
  }

  // Sort default by scopedBondRune desc and assign ranks + relative slash metrics.
  const medianSlashPerNode = medianOf(scopedAllNodes.map((n) => n.slashPoints));
  const meanSlashPerNode = safeDiv(totalScopedSlashPoints, scopedAllNodes.length);
  const medianOpAvgSlash = medianOf(rawOperators.map((op) => op.avgSlashPerNode));

  const operators = rawOperators
    .sort((a, b) => b.scopedBondRune - a.scopedBondRune || a.operatorAddress.localeCompare(b.operatorAddress))
    .map((op, index) => ({
      ...op,
      rank: index + 1,
      slashRatioToMedian: medianOpAvgSlash > 0 ? op.avgSlashPerNode / medianOpAvgSlash : 0,
      isLowSlash: op.jailedCount === 0 && op.avgSlashPerNode <= medianOpAvgSlash,
      isHighSlash: op.jailedCount > 0 || (medianOpAvgSlash > 0
        ? op.avgSlashPerNode > medianOpAvgSlash * 1.25
        : op.avgSlashPerNode > 0),
      isFastVoter: op.voteMedianResponseMs !== null
        && op.voteMedianResponseMs <= 12 * 3_600_000
        && op.votedProposalCount >= 3
    }));

  const bondVector = operators.map((op) => op.scopedBondRune);
  const slotVector = [...operators].map((op) => op.scopedNodeCount).sort((a, b) => b - a);
  const { hhi: opBondHhi, effectiveN: opEffectiveN } = computeHhi(bondVector);
  const opBondGini = computeGini(bondVector);

  const multiNodeOps = operators.filter((op) => op.scopedNodeCount >= 2);
  const multiNodeSlots = multiNodeOps.reduce((s, op) => s + op.scopedNodeCount, 0);

  const voteAvgs = operators.map((op) => op.voteAvgResponseMs).filter((v) => v !== null);
  const voteMeds = operators.map((op) => op.voteMedianResponseMs).filter((v) => v !== null);
  const medianVoteAvgMs = voteAvgs.length ? medianOf(voteAvgs) : null;
  const meanVoteAvgMs = voteAvgs.length
    ? Math.round(voteAvgs.reduce((s, v) => s + v, 0) / voteAvgs.length)
    : null;
  const medianVoteMedMs = voteMeds.length ? medianOf(voteMeds) : null;

  const uniqueBpAllScoped = new Set();
  for (const n of scopedAllNodes) {
    if (n.operatorAddress) uniqueBpAllScoped.add(n.operatorAddress);
    for (const p of n.countedProviders) uniqueBpAllScoped.add(p.bondAddress);
  }

  const wAvgFeeAll = safeDiv(
    scopedAllNodes.reduce((s, n) => s + n.totalBondRune * n.feePct, 0),
    totalScopedBondRune
  );

  // Breakdown distributions for the Breakdown tab.
  const fleetCohorts = FLEET_SIZE_COHORTS.map((cohort) => {
    const members = operators.filter((op) => op.scopedNodeCount >= cohort.min && op.scopedNodeCount <= cohort.max);
    const nodeCount = members.reduce((s, op) => s + op.scopedNodeCount, 0);
    const bondRune = members.reduce((s, op) => s + op.scopedBondRune, 0);
    return {
      ...cohort,
      operatorCount: members.length,
      operatorSharePct: safeDiv(members.length, operators.length) * 100,
      nodeCount,
      nodeSharePct: safeDiv(nodeCount, scopedAllNodes.length) * 100,
      bondRune,
      bondSharePct: safeDiv(bondRune, totalScopedBondRune) * 100
    };
  });

  const ownBondTiers = OWN_BOND_TIERS.map((tier) => {
    const members = operators.filter((op) => tier.match(op.ownBondPct));
    const bondRune = members.reduce((s, op) => s + op.scopedBondRune, 0);
    const ownRune = members.reduce((s, op) => s + op.ownBondRune, 0);
    return {
      id: tier.id,
      label: tier.label,
      operatorCount: members.length,
      operatorSharePct: safeDiv(members.length, operators.length) * 100,
      bondRune,
      bondSharePct: safeDiv(bondRune, totalScopedBondRune) * 100,
      ownRune
    };
  });

  const slashTiers = [
    { id: 'best', label: '≤ 0.85× Median', match: (op) => medianOpAvgSlash > 0 ? op.avgSlashPerNode <= medianOpAvgSlash * 0.85 : op.avgSlashPerNode === 0 },
    { id: 'normal', label: '0.85× – 1.25× Med', match: (op) => medianOpAvgSlash > 0 && op.avgSlashPerNode > medianOpAvgSlash * 0.85 && op.avgSlashPerNode <= medianOpAvgSlash * 1.25 },
    { id: 'elevated', label: '1.25× – 2.0× Med', match: (op) => medianOpAvgSlash > 0 && op.avgSlashPerNode > medianOpAvgSlash * 1.25 && op.avgSlashPerNode <= medianOpAvgSlash * 2 },
    { id: 'high', label: '> 2.0× Median', match: (op) => medianOpAvgSlash > 0 && op.avgSlashPerNode > medianOpAvgSlash * 2 }
  ].map((tier) => {
    const members = operators.filter(tier.match);
    const nodeCount = members.reduce((s, op) => s + op.scopedNodeCount, 0);
    return {
      id: tier.id,
      label: tier.label,
      operatorCount: members.length,
      operatorSharePct: safeDiv(members.length, operators.length) * 100,
      nodeCount
    };
  });

  const voteSpeedTiers = VOTE_SPEED_TIERS.map((tier) => {
    const members = operators.filter((op) => tier.match(op.voteAvgResponseMs));
    const nodeCount = members.reduce((s, op) => s + op.scopedNodeCount, 0);
    return {
      id: tier.id,
      label: tier.label,
      operatorCount: members.length,
      operatorSharePct: safeDiv(members.length, operators.length) * 100,
      nodeCount
    };
  });

  return {
    scope,
    currentHeight,
    asOf: snapshot?.as_of || snapshot?.source_updated_at || null,
    stale: Boolean(snapshot?.stale),
    runePriceUsd,
    highestActiveVersion,
    governance,
    votesAvailable: Boolean(voteStats),
    operationalVotesAvailable: operationalVoteData.available,
    lastChurnHeight: resolvedLastChurnHeight,
    leaderboardAvailable: leaderboardByNode.size > 0,
    summary: {
      operatorCount: operators.length,
      multiNodeOpCount: multiNodeOps.length,
      soloOpCount: operators.length - multiNodeOps.length,
      multiNodeSlotCount: multiNodeSlots,
      multiNodeSlotPct: safeDiv(multiNodeSlots, scopedAllNodes.length) * 100,
      nodeCount: scopedAllNodes.length,
      uniqueBpCount: uniqueBpAllScoped.size,
      totalBondRune: totalScopedBondRune,
      totalBondUsd: totalScopedBondRune * runePriceUsd,
      totalOwnBondRune: totalScopedOwnBondRune,
      totalOwnBondUsd: totalScopedOwnBondRune * runePriceUsd,
      ownBondPct: safeDiv(totalScopedOwnBondRune, totalScopedBondRune) * 100,
      wAvgFeePct: wAvgFeeAll,
      totalSlashPoints: totalScopedSlashPoints,
      meanSlashPerNode,
      medianSlashPerNode,
      medianOpAvgSlash,
      jailedNodeCount: scopedAllNodes.filter((n) => n.isJailed).length,
      opBondGini,
      opBondHhi,
      opEffectiveN,
      opsFor33Slots: countForThreshold(slotVector, scopedAllNodes.length, 1 / 3),
      opsFor50Slots: countForThreshold(slotVector, scopedAllNodes.length, 0.5),
      opsFor667Slots: countForThreshold(slotVector, scopedAllNodes.length, 2 / 3),
      opsFor667Bond: countForThreshold(bondVector, totalScopedBondRune, 2 / 3),
      trackedProposalCount,
      voteBreakdown,
      votingOperatorCount: voteAvgs.length,
      medianVoteAvgMs,
      meanVoteAvgMs,
      medianVoteMedMs
    },
    breakdown: {
      fleetCohorts,
      ownBondTiers,
      slashTiers,
      voteSpeedTiers
    },
    operators
  };
}

export function filterOperators(operators = [], {
  quickFilter = 'all',
  search = ''
} = {}) {
  const q = String(search || '').trim().toLowerCase();

  return operators.filter((op) => {
    if (quickFilter === 'multi-node' && op.scopedNodeCount < 2) return false;
    if (quickFilter === 'self-bonded' && op.ownBondPct < 50) return false;
    if (quickFilter === 'low-own-bond' && op.ownBondPct >= 1) return false;
    if (quickFilter === 'high-fee' && op.wAvgFeePct < 20) return false;
    if (quickFilter === 'runebond' && !op.hasRunebond) return false;
    if (quickFilter === 'low-slash' && !op.isLowSlash) return false;
    if (quickFilter === 'high-slash' && !op.isHighSlash) return false;
    if (quickFilter === 'fast-voters' && !op.isFastVoter) return false;
    if (quickFilter === 'no-votes' && op.votedProposalCount > 0) return false;

    if (q) {
      const hay = [
        op.operatorAddress,
        op.shortOperator,
        op.runebondName || '',
        op.censorFlag ? 'censor' : '',
        op.hasRunebond ? 'runebond' : '',
        op.hasBrune ? 'brune' : '',
        ...op.versions,
        ...op.nodes.map((n) => `${n.nodeAddress} ${n.shortNode} ${n.status} ${n.version} ${n.runebond?.name || ''}`),
        ...op.nodes.flatMap((n) => n.fundedProviders.map((p) => p.bondAddress))
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  });
}

export function sortOperators(operators = [], field = 'scopedBondRune', direction = 'desc') {
  const mult = direction === 'asc' ? 1 : -1;
  return [...operators].sort((a, b) => {
    // Keep missing (null) vote response times at the bottom regardless of sort direction.
    if (field === 'voteAvgResponseMs' || field === 'voteMedianResponseMs') {
      const av = a[field];
      const bv = b[field];
      if (av === null && bv === null) return b.scopedBondRune - a.scopedBondRune;
      if (av === null) return 1;
      if (bv === null) return -1;
      const diff = av - bv;
      if (diff !== 0) return diff * mult;
      return b.votedProposalCount - a.votedProposalCount || b.scopedBondRune - a.scopedBondRune;
    }

    let diff = 0;
    switch (field) {
      case 'operatorAddress':
        diff = a.operatorAddress.localeCompare(b.operatorAddress);
        break;
      case 'scopedNodeCount':
        diff = a.scopedNodeCount - b.scopedNodeCount;
        break;
      case 'uniqueBpCount':
        diff = a.uniqueBpCount - b.uniqueBpCount;
        break;
      case 'scopedBondRune':
        diff = a.scopedBondRune - b.scopedBondRune;
        break;
      case 'ownBondRune':
        diff = a.ownBondRune - b.ownBondRune;
        break;
      case 'ownBondPct':
        diff = a.ownBondPct - b.ownBondPct;
        break;
      case 'wAvgFeePct':
        diff = a.wAvgFeePct - b.wAvgFeePct;
        break;
      case 'avgSlashPerNode':
        diff = a.avgSlashPerNode - b.avgSlashPerNode;
        break;
      case 'totalSlashPoints':
        diff = a.totalSlashPoints - b.totalSlashPoints;
        break;
      case 'votedProposalCount':
        diff = a.votedProposalCount - b.votedProposalCount;
        break;
      default:
        diff = a.scopedBondRune - b.scopedBondRune;
    }

    if (diff !== 0) return diff * mult;
    return b.scopedBondRune - a.scopedBondRune || a.operatorAddress.localeCompare(b.operatorAddress);
  });
}
