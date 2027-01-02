/**
 * Per-churn direct bond slash (bond_cost) derivation and bounded backfill.
 *
 * THORChain deducts direct bond slashes (vault theft, TSS failure, ban) straight
 * from `provider.bond` (`bp.Adjust(na.Bond)`). By comparing each node's observed
 * pre-churn bond (`churnHeight - 1`) against the expected bond carried from the
 * preceding churn plus verified Midgard `bond`, `unbond`, and `rebond` actions
 * in `(prevChurnHeight, churnHeight)`, we isolate real direct bond slashes
 * without confusing user unbonds, operator removals, or Bond Yield payouts.
 */

import { loadAcquisition } from './acquisition-cache.js';
import { fetchNodeAtHeight } from './bond-history-acquisition.js';
import { historicalBondHeight } from './bond-history-rpc.js';
import { isProviderPrunedStateError } from './provider-cooldown.js';

/** Ignore sub-0.1 RUNE node msg gas fees (0.02 RUNE prorated) and integer rounding dust. */
export const BOND_SLASH_MIN_TOR = 10_000_000;

function toNonNegInt(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
}

function normAddr(value) {
  return String(value || '').trim().toLowerCase();
}

/**
 * Sum net user-initiated bond transfers (`bond` - `unbond` +/- `rebond`) per
 * node in `(prevHeight, churnHeight)`.
 */
export function extractNodeBondActionDeltas(bondAddress, bondTxEvents, prevHeight, churnHeight) {
  const target = normAddr(bondAddress);
  const deltasByNode = new Map();
  const ambiguousNodes = new Set();

  for (const event of bondTxEvents || []) {
    const height = Number(event?.action_height);
    if (!Number.isFinite(height) || height <= prevHeight || height >= churnHeight) continue;

    const raw = event?.raw_action || {};
    const type = normAddr(event?.action_type || raw?.type || 'bond');
    const node = normAddr(
      event?.node_address
      || raw?.metadata?.bond?.nodeAddress
      || raw?.metadata?.rebond?.nodeAddress
    );
    if (!node) continue;

    if (type === 'bond') {
      const amount = toNonNegInt(raw?.in?.[0]?.coins?.[0]?.amount ?? raw?.out?.[0]?.coins?.[0]?.amount);
      if (amount > 0) {
        deltasByNode.set(node, (deltasByNode.get(node) || 0) + amount);
      }
      continue;
    }

    if (type === 'unbond') {
      const amount = toNonNegInt(raw?.out?.[0]?.coins?.[0]?.amount ?? raw?.in?.[0]?.coins?.[0]?.amount);
      if (amount > 0) {
        deltasByNode.set(node, (deltasByNode.get(node) || 0) - amount);
      }
      continue;
    }

    if (type === 'rebond') {
      const amount = toNonNegInt(raw?.in?.[0]?.coins?.[0]?.amount ?? raw?.out?.[0]?.coins?.[0]?.amount);
      const fromAddr = normAddr(raw?.in?.[0]?.address);
      const toAddr = normAddr(raw?.metadata?.rebond?.newBondAddress);
      if (!(amount > 0) || (!fromAddr && !toAddr)) {
        ambiguousNodes.add(node);
        continue;
      }
      if (fromAddr === target && toAddr !== target) {
        deltasByNode.set(node, (deltasByNode.get(node) || 0) - amount);
      } else if (toAddr === target && fromAddr !== target) {
        deltasByNode.set(node, (deltasByNode.get(node) || 0) + amount);
      } else if (fromAddr !== target && toAddr !== target) {
        ambiguousNodes.add(node);
      }
    }
  }

  return { deltasByNode, ambiguousNodes };
}

/**
 * Extract one provider's bond, churn reward share, and Bond Yield rebonded
 * portion from a `types.Query/Node` snapshot at `churnHeight - 1`.
 */
export function extractProviderNodeSnapshot(nodeData, bondAddress) {
  const target = normAddr(bondAddress);
  if (!nodeData) {
    return { bond: 0, reward: 0, rebonded: 0, bps: 0, status: '' };
  }
  const providers = Array.isArray(nodeData?.bond_providers?.providers)
    ? nodeData.bond_providers.providers
    : [];
  const totalBond = providers.reduce((sum, provider) => sum + toNonNegInt(provider?.bond), 0);
  const operatorFee = Math.max(0, Math.min(10000, Number(nodeData?.bond_providers?.node_operator_fee || 0))) / 10000;
  const netAward = Math.max(0, Number(nodeData?.current_award || 0)) * (1 - operatorFee);

  const match = providers.find((provider) => normAddr(provider?.bond_address) === target);
  const bond = toNonNegInt(match?.bond);
  if (!(bond > 0) || !(totalBond > 0)) {
    return { bond: 0, reward: 0, rebonded: 0, bps: 0, status: String(nodeData?.status || '') };
  }
  const reward = Math.round((bond / totalBond) * netAward);
  const rawBps = Number(match?.bps ?? match?.bond_yield?.bps ?? 0);
  const bps = Number.isFinite(rawBps) ? Math.max(0, Math.min(10000, Math.trunc(rawBps))) : 0;
  const payout = Math.floor((reward * bps) / 10000);
  const rebonded = Math.max(0, reward - payout);

  return {
    bond,
    reward,
    rebonded,
    bps,
    status: String(nodeData?.status || '')
  };
}

/**
 * Compute total direct bond slashes (`>= 0`, in 1e8 base units) across all
 * active provider nodes for one churn interval `(prevHeight, churnHeight)`.
 * Returns `null` when required historical node snapshots are missing.
 */
export function computeChurnBondSlash({
  bondAddress,
  prevNodesByAddress,
  curNodesByAddress,
  bondTxEvents,
  prevHeight,
  churnHeight,
  minSlashTor = BOND_SLASH_MIN_TOR
}) {
  if (!(prevHeight > 0) || !(churnHeight > prevHeight)) return 0;
  if (!curNodesByAddress || curNodesByAddress.size === 0) return null;

  const { deltasByNode, ambiguousNodes } = extractNodeBondActionDeltas(
    bondAddress,
    bondTxEvents,
    prevHeight,
    churnHeight
  );

  let totalSlash = 0;
  for (const [rawNode, curNodeData] of curNodesByAddress.entries()) {
    const node = normAddr(rawNode);
    const cur = extractProviderNodeSnapshot(curNodeData, bondAddress);
    // Only evaluate nodes where the provider still holds bond at churnHeight - 1;
    // zero-bond rows include operator removals (UNBOND:node:0:provider) and exits.
    if (!(cur.bond > 0)) continue;
    if (ambiguousNodes.has(node)) continue;

    if (!prevNodesByAddress || !prevNodesByAddress.has(node)) {
      return null;
    }
    const prev = extractProviderNodeSnapshot(prevNodesByAddress.get(node), bondAddress);
    const startBond = prev.bond > 0 ? prev.bond + prev.rebonded : 0;
    const userDelta = deltasByNode.get(node) || 0;
    const expectedBond = startBond + userDelta;
    const shortfall = expectedBond - cur.bond;
    if (shortfall >= minSlashTor) {
      totalSlash += Math.round(shortfall);
    }
  }

  return totalSlash;
}

async function loadCachedHistoricalNode(nodeAddress, height, options = {}) {
  const targetHeight = historicalBondHeight(height);
  const identity = { address: normAddr(nodeAddress), height: targetHeight };

  // Prefer durable source_observations cache (v2, then legacy v1) so already-
  // fetched churn histories derive slashes with zero upstream RPC calls.
  const cachedV2 = await (options.loadAcquisition || loadAcquisition)(
    options.client,
    'thorchain-mainnet:historical-node:v2',
    identity,
    { requireComplete: true }
  );
  if (cachedV2?.payload?.data) return cachedV2.payload.data;

  const cachedV1 = await (options.loadAcquisition || loadAcquisition)(
    options.client,
    'thorchain-mainnet:historical-node:v1',
    identity,
    { requireComplete: true }
  );
  if (cachedV1?.payload?.data) return cachedV1.payload.data;

  return null;
}

async function defaultLoadHistoricalNode(nodeAddress, height, options = {}) {
  const cached = await loadCachedHistoricalNode(nodeAddress, height, options);
  if (cached) return cached;
  if (options.cacheOnly) return null;
  const targetHeight = historicalBondHeight(height);
  return (options.fetchNodeAtHeight || fetchNodeAtHeight)(normAddr(nodeAddress), targetHeight, options);
}

/**
 * Bounded metadata backfill for `bond_history.bond_slash`.
 * Requires a complete `bond,unbond,rebond` action scan so unbonds are never
 * mistaken for slashes. Never recalculates or replaces existing bond stacks.
 */
export async function backfillBondSlashes(bondAddress, nodeAddresses, rows, bondTxEvents, options = {}) {
  if (!options.bondTxComplete) {
    return { updated: [], complete: false, continuing: false, archiveUnavailable: false };
  }

  const sorted = [...(rows || [])].sort((a, b) => Number(a.churn_height) - Number(b.churn_height));
  if (sorted.length === 0) {
    return { updated: [], complete: true, continuing: false, archiveUnavailable: false };
  }

  const updated = [];
  let archiveUnavailable = false;
  let transientFailure = false;
  const limit = Math.max(1, Math.trunc(Number(options.limit) || 25));

  // Baseline churn (index 0) has no preceding churn snapshot to diff against.
  if (sorted[0].bond_slash == null) {
    sorted[0].bond_slash = 0;
    updated.push(sorted[0]);
  }

  const pendingIndices = [];
  for (let i = sorted.length - 1; i >= 1; i -= 1) {
    if (sorted[i].bond_slash == null) pendingIndices.push(i);
  }

  const customLoadNode = options.loadNode || null;
  const snapshotCache = new Map();
  const getCachedNodeSnapshot = async (node, height) => {
    const key = `${node}:${height}`;
    if (snapshotCache.has(key)) return snapshotCache.get(key);
    const data = customLoadNode
      ? await customLoadNode(node, height, { ...options, cacheOnly: true })
      : await loadCachedHistoricalNode(node, height, options);
    if (data) snapshotCache.set(key, data);
    return data;
  };
  const getNodeSnapshot = async (node, height) => {
    const key = `${node}:${height}`;
    if (snapshotCache.has(key)) return snapshotCache.get(key);
    const data = customLoadNode
      ? await customLoadNode(node, height, options)
      : await defaultLoadHistoricalNode(node, height, options);
    snapshotCache.set(key, data);
    return data;
  };

  let visited = 0;
  for (const index of pendingIndices.slice(0, limit)) {
    visited += 1;
    const row = sorted[index];
    const prevRow = sorted[index - 1];
    const churnHeight = Number(row.churn_height);
    const prevHeight = Number(prevRow.churn_height);
    const rowNodes = Array.isArray(row.node_addresses) && row.node_addresses.length > 0
      ? row.node_addresses
      : nodeAddresses;
    const normalizedNodes = [...new Set((rowNodes || []).map(normAddr).filter((addr) => addr.startsWith('thor1')))];
    if (normalizedNodes.length === 0) {
      row.bond_slash = 0;
      updated.push(row);
      continue;
    }

    try {
      const curNodesByAddress = new Map();
      const prevNodesByAddress = new Map();
      const uncachedCurNodes = [];
      let cachedBondSum = 0;
      let missingRequired = false;

      // Pass 1: Check durable cache first. If cached node snapshots already
      // account for 100% of row.user_bond, any uncached nodes held zero bond
      // at churnHeight - 1 and do not need archive RPC calls.
      for (const node of normalizedNodes) {
        const curData = await getCachedNodeSnapshot(node, churnHeight - 1);
        if (curData) {
          curNodesByAddress.set(node, curData);
          cachedBondSum += extractProviderNodeSnapshot(curData, bondAddress).bond;
        } else {
          uncachedCurNodes.push(node);
        }
      }

      const expectedRowBond = row.user_bond != null ? toNonNegInt(row.user_bond) : null;
      const cacheCoversRowBond = expectedRowBond != null
        && curNodesByAddress.size > 0
        && Math.abs(cachedBondSum - expectedRowBond) <= 1;

      if (!cacheCoversRowBond && uncachedCurNodes.length > 0) {
        for (const node of uncachedCurNodes) {
          const curData = await getNodeSnapshot(node, churnHeight - 1);
          if (!curData) {
            missingRequired = true;
            break;
          }
          curNodesByAddress.set(node, curData);
        }
      }

      if (!missingRequired) {
        for (const [node, curData] of curNodesByAddress.entries()) {
          const curSnap = extractProviderNodeSnapshot(curData, bondAddress);
          if (!(curSnap.bond > 0)) continue;
          const prevData = await getNodeSnapshot(node, prevHeight - 1);
          if (!prevData) {
            missingRequired = true;
            break;
          }
          prevNodesByAddress.set(node, prevData);
        }
      }

      if (missingRequired) {
        archiveUnavailable = true;
        continue;
      }

      const slash = computeChurnBondSlash({
        bondAddress,
        prevNodesByAddress,
        curNodesByAddress,
        bondTxEvents,
        prevHeight,
        churnHeight
      });
      if (slash != null) {
        row.bond_slash = slash;
        updated.push(row);
      }
    } catch (error) {
      if (isProviderPrunedStateError(error)) {
        archiveUnavailable = true;
        continue;
      }
      transientFailure = true;
      break;
    }
  }

  const remaining = pendingIndices.length - visited;
  return {
    updated,
    complete: !transientFailure && !archiveUnavailable && remaining === 0,
    continuing: !transientFailure && remaining > 0 && visited === limit,
    archiveUnavailable
  };
}
