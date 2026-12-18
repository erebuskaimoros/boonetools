/**
 * Shared 2/3-consensus governance vote response-time calculation.
 *
 * Used by both `backend/src/handlers/node-votes.js` (to publish precomputed
 * operator/node response summaries inside `node-votes-summary:v1`) and the
 * frontend Operators dashboard (as a seamless fallback when reading legacy
 * `/node-votes` payloads).
 *
 * Scope & Methodology (v4 — 2/3 governance votes + rolling network version updates):
 * - Includes votes requiring 2/3 validator consensus:
 *   `economic` Mimirs, ADRs (`ADR*`), scheduled `upgrade` proposals (`UPGRADE-*`),
 *   AND rolling network `version` updates (`MsgSetVersion` / `set_version`, e.g.
 *   `v3.22.2`). Excludes 3-vote `operational` Mimirs and hard-fork `set_version`
 *   auto-bumps already tracked via `UPGRADE-*` proposals.
 * - Groups proposals by:
 *   - `mimir_key` for `upgrade` proposals and `ADR*` keys (all stances share one
 *     governance campaign, e.g. approve/reject or yes/no).
 *   - `${mimir_key}=${vote_value}` for other `economic` Mimirs so separate
 *     value-change campaigns months apart (e.g. `MEMOLESSTXNCOST=200000` vs
 *     `MEMOLESSTXNCOST=2000000`) are measured against their own campaign start.
 *   - `VERSION-${semver}` for rolling network version updates (`set_version`).
 * - Qualification filters:
 *   - Governance votes require at least `minNodes` distinct voting nodes (default: 10).
 *   - Network version updates exclude any semver matching a scheduled `UPGRADE-*`
 *     hard-fork proposal, require valid `X.Y.Z` semver, and must either reach
 *     2/3 validator adoption (`>= versionConsensusThreshold` distinct nodes) OR
 *     be actively rolling out above the highest adopted network version with at
 *     least `minNodes` distinct nodes.
 * - Eligibility & missed-vote penalty:
 *   - A proposal is **eligible** for a node (or operator) if the node (or at
 *     least one of the operator's active nodes) was already active when the
 *     proposal went live (`active_block_height <= proposal.first_vote_height`),
 *     OR if the node actually participated and already existed as a validator
 *     before launch (`known_since_height <= proposal.first_vote_height`,
 *     preserving history for veteran nodes that churned out and back in).
 *   - If an eligible active node/operator **voted / updated**, its delay is
 *     `earliestNodeEventMs - proposal.firstVoteMs` (weighting every proposal
 *     equally per operator regardless of fleet size).
 *   - If an eligible active node/operator **did not vote / update**, the miss
 *     counts against its average & median:
 *     - If the proposal **succeeded (passed)** (or reached 2/3 adoption for
 *       version updates), penalty is `passedAtMs - firstVoteMs`.
 *     - If the proposal **never succeeded**, penalty is uncapped: `nowMs - firstVoteMs`
 *       (full elapsed time since launch).
 *   - Proposals that went live *before* a newly-activated node existed do not
 *     penalize that node (and late helpful votes/updates on pre-existing items
 *     are marked `pre-active` rather than distorting the operator's average).
 */

import { adrNumber } from './keys.js';

export const CONSENSUS_RESPONSE_METHODOLOGY_VERSION = 4;
export const DEFAULT_SUPERMAJORITY_MIN_NODES = 10;

const REMOVAL_VALUES = new Set(['-1', 'remove', 'removed', 'unset', 'clear']);
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/i;

function normalizeSemver(value) {
  const match = String(value ?? '').trim().match(SEMVER_RE);
  if (!match) return '';
  return `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`;
}

function compareSemver(a, b) {
  const pa = normalizeSemver(a).split('.').map(Number);
  const pb = normalizeSemver(b).split('.').map(Number);
  if (pa.length !== 3 && pb.length !== 3) return 0;
  if (pa.length !== 3) return -1;
  if (pb.length !== 3) return 1;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function normalizeKey(value) {
  return String(value ?? '').trim().toUpperCase();
}

function normalizeAddress(value) {
  return String(value ?? '').trim();
}

function toPosInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function isRemovalEvent(row) {
  if (row?.vote_removed === true) return true;
  const val = String(row?.vote_value ?? '').trim().toLowerCase();
  return !val || REMOVAL_VALUES.has(val);
}

function parseTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function medianOf(sortedAsc) {
  if (!sortedAsc.length) return null;
  const mid = Math.floor(sortedAsc.length / 2);
  return sortedAsc.length % 2 === 1
    ? sortedAsc[mid]
    : Math.round((sortedAsc[mid - 1] + sortedAsc[mid]) / 2);
}

function meanOf(values) {
  if (!values.length) return null;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return Math.round(sum / values.length);
}

export function classifyConsensusVoteSubtype(mimirKey, category) {
  const key = normalizeKey(mimirKey);
  const cat = String(category || '').trim().toLowerCase();
  if (cat === 'version' || key.startsWith('VERSION-')) return 'version';
  if (cat === 'upgrade' || key.startsWith('UPGRADE-')) return 'upgrade';
  if (cat !== 'economic') return null;
  if (adrNumber(key) !== null) return 'adr';
  return 'economic';
}

export function proposalIdForVote(mimirKey, category, voteValue) {
  const key = normalizeKey(mimirKey);
  const subtype = classifyConsensusVoteSubtype(key, category);
  if (!subtype) return null;
  if (subtype === 'version') {
    const version = normalizeSemver(voteValue || key.replace(/^VERSION-/i, ''));
    if (!version) return null;
    const id = `VERSION-${version}`;
    return { id, key: id, subtype: 'version', label: `v${version}`, value: version };
  }
  if (subtype === 'upgrade' || subtype === 'adr') {
    return { id: key, key, subtype, label: key, value: null };
  }
  const value = String(voteValue ?? '').trim();
  if (!value) return null;
  return { id: `${key}=${value}`, key, subtype, label: `${key} = ${value}`, value };
}

function buildNodeDirectory({ nodes = [], nodeToOperator = null } = {}) {
  const byNode = new Map();

  if (nodeToOperator instanceof Map) {
    for (const [node, op] of nodeToOperator.entries()) {
      const n = normalizeAddress(node);
      const o = normalizeAddress(op);
      if (n && o) byNode.set(n, { nodeAddress: n, operatorAddress: o, isActive: false, activeBlockHeight: 0 });
    }
  } else if (Array.isArray(nodeToOperator)) {
    for (const item of nodeToOperator) {
      const n = normalizeAddress(item?.node_address || item?.nodeAddress);
      const o = normalizeAddress(item?.operator_address || item?.node_operator_address || item?.operatorAddress);
      if (!n) continue;
      const isActive = Boolean(item?.is_active || String(item?.status || item?.node_status || '').toLowerCase() === 'active');
      const activeBlockHeight = toPosInt(item?.active_block_height ?? item?.activeBlockHeight ?? item?.status_since ?? item?.statusSince);
      byNode.set(n, { nodeAddress: n, operatorAddress: o || n, isActive, activeBlockHeight });
    }
  } else if (nodeToOperator && typeof nodeToOperator === 'object') {
    for (const [node, op] of Object.entries(nodeToOperator)) {
      const n = normalizeAddress(node);
      const o = normalizeAddress(op);
      if (n && o) byNode.set(n, { nodeAddress: n, operatorAddress: o, isActive: false, activeBlockHeight: 0 });
    }
  }

  for (const raw of Array.isArray(nodes) ? nodes : []) {
    const n = normalizeAddress(raw?.node_address || raw?.nodeAddress);
    if (!n) continue;
    const o = normalizeAddress(raw?.node_operator_address || raw?.operator_address || raw?.operatorAddress);
    const status = String(raw?.status || raw?.node_status || '').trim().toLowerCase();
    const isActive = raw?.is_active === true || status === 'active';
    const activeBlockHeight = isActive
      ? toPosInt(raw?.active_block_height ?? raw?.activeBlockHeight ?? raw?.status_since ?? raw?.statusSince)
      : 0;
    const prev = byNode.get(n);
    byNode.set(n, {
      nodeAddress: n,
      operatorAddress: o || prev?.operatorAddress || n,
      isActive,
      activeBlockHeight: activeBlockHeight || prev?.activeBlockHeight || 0
    });
  }

  return byNode;
}

/**
 * Flatten raw historical vote rows OR `by_vote` groups into normalized event tuples,
 * plus capture earliest observed vote height per node across all vote history
 * (to distinguish veteran re-churned nodes from brand-new nodes).
 */
function extractCandidateEvents({ rows = [], byVote = [] } = {}) {
  const groupMetaByKey = new Map();
  const earliestVoteHeightByNode = new Map();
  const events = [];

  const recordNodeHeight = (nodeAddr, height) => {
    const n = normalizeAddress(nodeAddr);
    const h = toPosInt(height);
    if (!n || !h) return;
    const prev = earliestVoteHeightByNode.get(n);
    if (!prev || h < prev) earliestVoteHeightByNode.set(n, h);
  };

  for (const group of Array.isArray(byVote) ? byVote : []) {
    const key = normalizeKey(group?.mimir_key || group?.vote_key);
    if (!key) continue;
    const effectiveHistory = (Array.isArray(group?.effective_history) ? group.effective_history : [])
      .map((entry) => ({
        effectiveValue: entry?.effective_value != null ? String(entry.effective_value).trim() : '',
        timeMs: parseTimeMs(entry?.block_time),
        changeSource: String(entry?.change_source || '').trim().toLowerCase()
      }))
      .filter((entry) => entry.timeMs > 0);
    groupMetaByKey.set(key, {
      effectiveHistory,
      currentValue: group?.current_value != null ? String(group.current_value).trim() : null,
      consensusThreshold: toPosInt(group?.consensus_threshold),
      passedAtMs: parseTimeMs(group?.passed_at),
      consensusReady: Boolean(group?.consensus_ready),
      proposalApproved: Boolean(group?.proposal?.approved)
    });
    if (rows.length === 0 && Array.isArray(group?.vote_history)) {
      const cat = group.mimir_category || group.vote_category || '';
      for (const evt of group.vote_history) {
        recordNodeHeight(evt?.node_address, evt?.block_height ?? evt?.height);
        events.push({
          mimir_key: evt?.mimir_key || evt?.vote_key || key,
          mimir_category: evt?.mimir_category || evt?.vote_category || cat,
          node_address: evt?.node_address,
          operator_address: evt?.operator_address || evt?.node_operator_address,
          vote_value: evt?.vote_value,
          vote_removed: evt?.vote_removed,
          block_time: evt?.block_time,
          height: evt?.block_height ?? evt?.height
        });
      }
    }
  }

  if (rows.length > 0) {
    for (const row of rows) {
      recordNodeHeight(row?.node_address, row?.block_height ?? row?.height);
      events.push(row);
    }
  }

  return { events, groupMetaByKey, earliestVoteHeightByNode };
}

/**
 * Resolve whether and when a 2/3-consensus proposal succeeded (`passedAtMs`).
 *
 * Priority:
 * 1. Authoritative on-chain consensus event (`effective_history`, preferring
 *    `validator_consensus` over synthetic threshold crossings) matching this
 *    campaign (`effectiveValue === value` for economic Mimirs, any approval /
 *    effective value for upgrades and ADRs) at or after `firstVoteMs`.
 * 2. Group-level `passed_at` fallback (for upgrades/ADRs, or economic Mimirs
 *    whose `current_value` still matches `proposal.value`).
 * 3. Pre-`protocol_mimir_changes` adopted Mimirs/ADRs (where `current_value`
 *    matches on-chain, or a superseded earlier economic campaign crossed the
 *    2/3 threshold before a later campaign overwrote it): use the threshold-th
 *    distinct voter's timestamp if available, otherwise `lastVoteMs`.
 * 4. Otherwise the proposal never succeeded (`passed: false, passedAtMs: null`).
 */
function resolveProposalPass(proposal, meta, firstVoteMs, lastVoteMs) {
  const effectiveHistory = meta?.effectiveHistory || [];
  const matches = [];
  for (const entry of effectiveHistory) {
    if (entry.timeMs < firstVoteMs) continue;
    if (proposal.subtype === 'economic') {
      if (entry.effectiveValue === String(proposal.value ?? '')) {
        matches.push(entry);
      }
    } else if (proposal.subtype === 'upgrade') {
      if (entry.effectiveValue.toLowerCase() === 'approve' || entry.effectiveValue !== '') {
        matches.push(entry);
      }
    } else if (proposal.subtype === 'adr') {
      if (entry.effectiveValue !== '') {
        matches.push(entry);
      }
    }
  }

  if (matches.length > 0) {
    const authoritative = matches.filter((entry) => entry.changeSource === 'validator_consensus');
    const pool = authoritative.length > 0 ? authoritative : matches;
    pool.sort((a, b) => a.timeMs - b.timeMs);
    return { passed: true, passedAtMs: pool[0].timeMs };
  }

  if (meta?.passedAtMs && meta.passedAtMs >= firstVoteMs) {
    const economicMatchesCurrent = proposal.subtype !== 'economic'
      || (meta.currentValue !== null && meta.currentValue === String(proposal.value ?? ''));
    if (economicMatchesCurrent) {
      return { passed: true, passedAtMs: meta.passedAtMs };
    }
  }

  const threshold = meta?.consensusThreshold || 0;
  const adoptedCurrent = (
    (proposal.subtype === 'economic' && meta?.currentValue !== null && meta?.currentValue === String(proposal.value ?? ''))
    || (proposal.subtype === 'adr' && meta?.currentValue !== null && meta?.currentValue !== '')
    || (proposal.subtype === 'upgrade' && Boolean(meta?.proposalApproved))
  );
  const supersededPassed = (
    proposal.subtype === 'economic'
    && threshold > 0
    && proposal.firstByNode.size >= threshold
    && meta?.currentValue !== null
    && meta?.currentValue !== String(proposal.value ?? '')
    && effectiveHistory.some((entry) => entry.timeMs > lastVoteMs)
  );

  if (adoptedCurrent || supersededPassed) {
    let thresholdMs = null;
    if (threshold > 0 && proposal.firstByNode.size >= threshold) {
      const countsByVal = new Map();
      const sortedEntries = [...proposal.firstByNode.values()].sort((a, b) => a.timeMs - b.timeMs);
      for (const entry of sortedEntries) {
        const val = proposal.subtype === 'economic' ? String(proposal.value ?? '') : String(entry.voteValue || '');
        if (!val) continue;
        const nextCount = (countsByVal.get(val) || 0) + 1;
        countsByVal.set(val, nextCount);
        if (nextCount === threshold) {
          thresholdMs = entry.timeMs;
          break;
        }
      }
    }
    return { passed: true, passedAtMs: thresholdMs ?? lastVoteMs };
  }

  return { passed: false, passedAtMs: null };
}

function summarizeDelays(delays, votedDelays, votedCount, missedCount, eligibleCount, trackedProposals, extra = {}) {
  const sorted = [...delays].sort((a, b) => a - b);
  return {
    avg_response_ms: meanOf(sorted),
    median_response_ms: medianOf(sorted),
    voted_only_avg_ms: meanOf(votedDelays),
    voted_proposals: votedCount,
    missed_proposals: missedCount,
    eligible_proposals: eligibleCount,
    tracked_proposals: trackedProposals,
    participation_pct: eligibleCount > 0 ? (votedCount / eligibleCount) * 100 : 0,
    ...extra
  };
}

/**
 * Compute 2/3-consensus vote & rolling version-update response metrics by
 * operator and by node, applying active-at-launch eligibility and missed-item
 * penalties.
 *
 * @param {object} input
 * @param {Array<object>} [input.rows] Raw `node_votes` history rows.
 * @param {Array<object>} [input.byVote] `by_vote` groups (used for passed metadata and as event source when `rows` is omitted).
 * @param {Array<object>} [input.versionRows] Raw `node_version_updates` (`set_version`) rows.
 * @param {Array<object>} [input.upgradeProposals] Optional upgrade proposal records (to exclude scheduled hard forks from `versionRows`).
 * @param {number} [input.activeNodeCount] Active validator count (used to compute 2/3 version adoption threshold).
 * @param {string} [input.currentVersion] Current network version (fallback floor for filtering stale pre-window version tails).
 * @param {Array<object>} [input.nodes] Full THORNode `nodes` array (preferred: carries `status` & `active_block_height`).
 * @param {Map<string, string>|Record<string, string>|Array<object>} [input.nodeToOperator] Optional node -> operator fallback mapping.
 * @param {number} [input.minNodes] Minimum distinct voting nodes required for a proposal to qualify.
 * @param {number} [input.nowMs] Reference wall-clock timestamp in ms (defaults to `Date.now()`).
 * @param {boolean} [input.includeProposalDetails] Include per-proposal operator responses in each operator entry (default true).
 */
export function buildConsensusVoteResponse({
  rows = [],
  byVote = [],
  versionRows = [],
  upgradeProposals = [],
  activeNodeCount = 0,
  currentVersion = '',
  nodes = [],
  nodeToOperator = null,
  minNodes = DEFAULT_SUPERMAJORITY_MIN_NODES,
  nowMs = Date.now(),
  includeProposalDetails = true
} = {}) {
  const safeMinNodes = Math.max(1, Number(minNodes) || DEFAULT_SUPERMAJORITY_MIN_NODES);
  const refNowMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();

  const nodeDirectory = buildNodeDirectory({ nodes, nodeToOperator });
  const { events, groupMetaByKey, earliestVoteHeightByNode } = extractCandidateEvents({ rows, byVote });

  const proposalsById = new Map();
  const scheduledUpgradeVersions = new Set();

  const recordUpgradeVersion = (rawKeyOrName) => {
    const text = String(rawKeyOrName || '').trim();
    if (!text) return;
    const stripped = text.replace(/^UPGRADE-/i, '');
    const semver = normalizeSemver(stripped);
    if (semver) scheduledUpgradeVersions.add(semver);
  };

  for (const prop of Array.isArray(upgradeProposals) ? upgradeProposals : []) {
    recordUpgradeVersion(prop?.name || prop?.upgrade_name || prop?.mimir_key);
  }
  for (const group of Array.isArray(byVote) ? byVote : []) {
    const key = normalizeKey(group?.mimir_key || group?.vote_key);
    if (key.startsWith('UPGRADE-') || String(group?.mimir_category || group?.vote_category || '').toLowerCase() === 'upgrade') {
      recordUpgradeVersion(group?.upgrade_name || key);
    }
  }

  for (const evt of events) {
    if (isRemovalEvent(evt)) continue;
    const nodeAddress = normalizeAddress(evt?.node_address);
    if (!nodeAddress) continue;
    const timeMs = parseTimeMs(evt?.block_time);
    if (!timeMs) continue;
    const height = toPosInt(evt?.block_height ?? evt?.height);

    const key = normalizeKey(evt?.mimir_key || evt?.vote_key);
    const category = evt?.mimir_category || evt?.vote_category || '';
    if (key.startsWith('UPGRADE-') || String(category).toLowerCase() === 'upgrade') {
      recordUpgradeVersion(key);
    }
    const descriptor = proposalIdForVote(key, category, evt?.vote_value);
    if (!descriptor || descriptor.subtype === 'version') continue;

    let proposal = proposalsById.get(descriptor.id);
    if (!proposal) {
      proposal = {
        ...descriptor,
        firstByNode: new Map(),
        firstVoteHeight: Infinity
      };
      proposalsById.set(descriptor.id, proposal);
    }

    if (height > 0 && height < proposal.firstVoteHeight) {
      proposal.firstVoteHeight = height;
    }

    const dirEntry = nodeDirectory.get(nodeAddress);
    const opAddress = dirEntry?.operatorAddress
      || normalizeAddress(evt?.operator_address || evt?.node_operator_address)
      || '';

    const prev = proposal.firstByNode.get(nodeAddress);
    if (!prev || timeMs < prev.timeMs) {
      proposal.firstByNode.set(nodeAddress, {
        timeMs,
        height,
        operatorAddress: opAddress,
        voteValue: String(evt?.vote_value ?? '').trim()
      });
    } else if (!prev.operatorAddress && opAddress) {
      prev.operatorAddress = opAddress;
    }
  }

  // Ingest rolling network version updates (`set_version` / MsgSetVersion),
  // skipping protocol finalize_block auto-bumps and scheduled UPGRADE-* hard forks.
  const versionProposalsById = new Map();
  for (const evt of Array.isArray(versionRows) ? versionRows : []) {
    const origin = String(evt?.origin || 'tx').trim().toLowerCase();
    if (origin === 'finalize_block') continue;
    const nodeAddress = normalizeAddress(evt?.node_address);
    if (!nodeAddress) continue;
    const timeMs = parseTimeMs(evt?.block_time);
    if (!timeMs) continue;
    const height = toPosInt(evt?.block_height ?? evt?.height);
    if (height > 0) {
      const prevH = earliestVoteHeightByNode.get(nodeAddress);
      if (!prevH || height < prevH) earliestVoteHeightByNode.set(nodeAddress, height);
    }

    const version = normalizeSemver(evt?.version ?? evt?.vote_value);
    if (!version || scheduledUpgradeVersions.has(version)) continue;

    const descriptor = proposalIdForVote(`VERSION-${version}`, 'version', version);
    if (!descriptor) continue;

    let proposal = versionProposalsById.get(descriptor.id);
    if (!proposal) {
      proposal = {
        ...descriptor,
        firstByNode: new Map(),
        firstVoteHeight: Infinity
      };
      versionProposalsById.set(descriptor.id, proposal);
    }

    if (height > 0 && height < proposal.firstVoteHeight) {
      proposal.firstVoteHeight = height;
    }

    const dirEntry = nodeDirectory.get(nodeAddress);
    const opAddress = dirEntry?.operatorAddress
      || normalizeAddress(evt?.operator_address || evt?.node_operator_address)
      || '';
    const rawStatus = String(evt?.node_status || '').trim().toLowerCase();
    // Only count version updates from nodes that were active at the time (skip Standby/Ready/Disabled).
    const activeAtEvent = rawStatus
      ? rawStatus === 'active'
      : Boolean(dirEntry ? dirEntry.isActive : true);
    if (!activeAtEvent) continue;

    const prev = proposal.firstByNode.get(nodeAddress);
    if (!prev || timeMs < prev.timeMs) {
      proposal.firstByNode.set(nodeAddress, {
        timeMs,
        height,
        operatorAddress: opAddress,
        voteValue: version,
        wasActive: true
      });
    } else {
      if (!prev.operatorAddress && opAddress) prev.operatorAddress = opAddress;
      prev.wasActive = true;
    }
  }

  const activeDirCount = [...nodeDirectory.values()].filter((n) => n.isActive).length;
  const effectiveActiveCount = toPosInt(activeNodeCount) || activeDirCount;
  const versionConsensusThreshold = effectiveActiveCount > 0
    ? Math.max(1, Math.ceil((2 / 3) * effectiveActiveCount))
    : safeMinNodes;

  let highestAdoptedVersion = normalizeSemver(currentVersion);
  for (const vp of versionProposalsById.values()) {
    if (vp.firstByNode.size >= versionConsensusThreshold) {
      if (!highestAdoptedVersion || compareSemver(vp.value, highestAdoptedVersion) > 0) {
        highestAdoptedVersion = vp.value;
      }
    }
  }

  const qualifiedVoteProposals = [...proposalsById.values()]
    .filter((proposal) => proposal.firstByNode.size >= safeMinNodes)
    .map((proposal) => {
      let firstVoteMs = Infinity;
      let lastVoteMs = 0;
      let firstHeight = proposal.firstVoteHeight;
      for (const entry of proposal.firstByNode.values()) {
        if (entry.timeMs < firstVoteMs) firstVoteMs = entry.timeMs;
        if (entry.timeMs > lastVoteMs) lastVoteMs = entry.timeMs;
        if (entry.height > 0 && entry.height < firstHeight) firstHeight = entry.height;
      }
      const spanMs = Math.max(0, lastVoteMs - firstVoteMs);
      const ageMs = Math.max(0, refNowMs - firstVoteMs);
      const meta = groupMetaByKey.get(proposal.key) || null;
      const { passed, passedAtMs } = resolveProposalPass(proposal, meta, firstVoteMs, lastVoteMs);
      const missedPenaltyMs = passed && passedAtMs !== null
        ? Math.round(Math.max(0, passedAtMs - firstVoteMs))
        : Math.round(ageMs);

      return {
        ...proposal,
        passed,
        passedAtMs,
        passedAt: passedAtMs ? new Date(passedAtMs).toISOString() : null,
        nodeCount: proposal.firstByNode.size,
        firstVoteMs,
        lastVoteMs,
        firstVoteHeight: Number.isFinite(firstHeight) ? firstHeight : 0,
        spanMs,
        missedPenaltyMs,
        firstVoteAt: new Date(firstVoteMs).toISOString(),
        lastVoteAt: new Date(lastVoteMs).toISOString()
      };
    });

  const qualifiedVersionProposals = [...versionProposalsById.values()]
    .filter((proposal) => {
      const reachedConsensus = proposal.firstByNode.size >= versionConsensusThreshold;
      const rollingOutNewer = proposal.firstByNode.size >= safeMinNodes
        && (!highestAdoptedVersion || compareSemver(proposal.value, highestAdoptedVersion) > 0);
      return reachedConsensus || rollingOutNewer;
    })
    .map((proposal) => {
      let firstVoteMs = Infinity;
      let lastVoteMs = 0;
      let firstHeight = proposal.firstVoteHeight;
      const sortedEntries = [...proposal.firstByNode.values()].sort((a, b) => a.timeMs - b.timeMs);
      for (const entry of sortedEntries) {
        if (entry.timeMs < firstVoteMs) firstVoteMs = entry.timeMs;
        if (entry.timeMs > lastVoteMs) lastVoteMs = entry.timeMs;
        if (entry.height > 0 && entry.height < firstHeight) firstHeight = entry.height;
      }
      const spanMs = Math.max(0, lastVoteMs - firstVoteMs);
      const ageMs = Math.max(0, refNowMs - firstVoteMs);
      const passed = sortedEntries.length >= versionConsensusThreshold;
      let passedAtMs = null;
      if (passed) {
        const activeEntries = sortedEntries.filter((entry) => entry.wasActive);
        const pool = activeEntries.length >= versionConsensusThreshold ? activeEntries : sortedEntries;
        passedAtMs = pool[versionConsensusThreshold - 1]?.timeMs ?? lastVoteMs;
      }
      const missedPenaltyMs = passed && passedAtMs !== null
        ? Math.round(Math.max(0, passedAtMs - firstVoteMs))
        : Math.round(ageMs);

      return {
        ...proposal,
        passed,
        passedAtMs,
        passedAt: passedAtMs ? new Date(passedAtMs).toISOString() : null,
        nodeCount: proposal.firstByNode.size,
        firstVoteMs,
        lastVoteMs,
        firstVoteHeight: Number.isFinite(firstHeight) ? firstHeight : 0,
        spanMs,
        missedPenaltyMs,
        firstVoteAt: new Date(firstVoteMs).toISOString(),
        lastVoteAt: new Date(lastVoteMs).toISOString()
      };
    });

  const qualifiedProposals = [...qualifiedVoteProposals, ...qualifiedVersionProposals]
    .sort((a, b) => b.firstVoteMs - a.firstVoteMs || a.id.localeCompare(b.id));

  const trackedProposals = qualifiedProposals.length;
  const breakdown = { upgrade: 0, adr: 0, economic: 0, version: 0 };
  for (const proposal of qualifiedProposals) {
    breakdown[proposal.subtype] = (breakdown[proposal.subtype] || 0) + 1;
  }

  // Gather all known nodes & operators (including active nodes/operators with 0 votes!).
  const allNodeAddresses = new Set(nodeDirectory.keys());
  const opTenure = new Map();
  const opActiveNodes = new Map();

  const ensureOpTenure = (opAddr) => {
    if (!opAddr) return null;
    let rec = opTenure.get(opAddr);
    if (!rec) {
      rec = { minActiveHeight: Infinity, minKnownHeight: Infinity, hasActiveTenure: false };
      opTenure.set(opAddr, rec);
    }
    return rec;
  };

  for (const [nodeAddr, info] of nodeDirectory.entries()) {
    const earliestH = earliestVoteHeightByNode.get(nodeAddr) || 0;
    const rec = ensureOpTenure(info.operatorAddress);
    if (info.isActive && info.operatorAddress) {
      let list = opActiveNodes.get(info.operatorAddress);
      if (!list) {
        list = [];
        opActiveNodes.set(info.operatorAddress, list);
      }
      list.push({ nodeAddress: nodeAddr, activeBlockHeight: info.activeBlockHeight || 0 });
    }
    if (info.isActive && info.activeBlockHeight > 0 && rec) {
      rec.hasActiveTenure = true;
      if (info.activeBlockHeight < rec.minActiveHeight) rec.minActiveHeight = info.activeBlockHeight;
      const known = earliestH > 0 ? Math.min(info.activeBlockHeight, earliestH) : info.activeBlockHeight;
      if (known < rec.minKnownHeight) rec.minKnownHeight = known;
    } else if (earliestH > 0 && rec && earliestH < rec.minKnownHeight) {
      rec.minKnownHeight = earliestH;
    }
  }

  for (const proposal of qualifiedProposals) {
    for (const [nodeAddr, entry] of proposal.firstByNode.entries()) {
      allNodeAddresses.add(nodeAddr);
      const opAddr = nodeDirectory.get(nodeAddr)?.operatorAddress || entry.operatorAddress;
      if (opAddr) ensureOpTenure(opAddr);
    }
  }

  // Per-node evaluation (active-at-launch eligibility + missed-vote penalty).
  const byNode = {};
  for (const nodeAddr of allNodeAddresses) {
    const info = nodeDirectory.get(nodeAddr) || null;
    const activeH = info?.isActive ? (info.activeBlockHeight || 0) : 0;
    const earliestH = earliestVoteHeightByNode.get(nodeAddr) || 0;
    const knownH = activeH > 0 && earliestH > 0 ? Math.min(activeH, earliestH) : (activeH || earliestH);

    const delays = [];
    const votedDelays = [];
    let votedCount = 0;
    let missedCount = 0;

    for (const proposal of qualifiedProposals) {
      const entry = proposal.firstByNode.get(nodeAddr) || null;
      const didVote = Boolean(entry);
      const activeAtLaunch = activeH > 0 && proposal.firstVoteHeight > 0 && activeH <= proposal.firstVoteHeight;
      const existedAtLaunch = knownH > 0 && proposal.firstVoteHeight > 0 && knownH <= proposal.firstVoteHeight;
      const noTenureData = activeH === 0 && proposal.firstVoteHeight === 0;

      const eligible = activeAtLaunch
        || (didVote && (existedAtLaunch || activeH === 0 || noTenureData));
      if (!eligible) continue;

      if (didVote) {
        const delayMs = Math.max(0, entry.timeMs - proposal.firstVoteMs);
        votedCount += 1;
        delays.push(delayMs);
        votedDelays.push(delayMs);
      } else {
        missedCount += 1;
        delays.push(proposal.missedPenaltyMs);
      }
    }

    const eligibleCount = votedCount + missedCount;
    if (eligibleCount === 0 && votedCount === 0) continue;

    byNode[nodeAddr] = summarizeDelays(
      delays,
      votedDelays,
      votedCount,
      missedCount,
      eligibleCount,
      trackedProposals
    );
  }

  // Pre-compute earliest operator vote per proposal.
  const proposalOpVotes = new Map();
  for (const proposal of qualifiedProposals) {
    const opEarliest = new Map();
    for (const [nodeAddr, entry] of proposal.firstByNode.entries()) {
      const opAddr = nodeDirectory.get(nodeAddr)?.operatorAddress || entry.operatorAddress;
      if (!opAddr) continue;
      let opEntry = opEarliest.get(opAddr);
      const delayMs = Math.max(0, entry.timeMs - proposal.firstVoteMs);
      if (!opEntry) {
        opEntry = { timeMs: entry.timeMs, delayMs, nodesVoted: 1, voterNodes: new Set([nodeAddr]), voteValue: entry.voteValue };
        opEarliest.set(opAddr, opEntry);
      } else {
        opEntry.nodesVoted += 1;
        opEntry.voterNodes.add(nodeAddr);
        if (entry.timeMs < opEntry.timeMs) {
          opEntry.timeMs = entry.timeMs;
          opEntry.delayMs = delayMs;
          opEntry.voteValue = entry.voteValue;
        }
      }
    }
    proposalOpVotes.set(proposal.id, opEarliest);
  }

  // Per-operator evaluation.
  const byOperator = {};
  for (const [opAddr, tenure] of opTenure.entries()) {
    const delays = [];
    const votedDelays = [];
    let votedCount = 0;
    let missedCount = 0;
    const subAcc = {
      upgrade: { delays: [], voted: 0, missed: 0 },
      adr: { delays: [], voted: 0, missed: 0 },
      economic: { delays: [], voted: 0, missed: 0 },
      version: { delays: [], voted: 0, missed: 0 }
    };
    const proposalsDetail = {};

    for (const proposal of qualifiedProposals) {
      const opEntry = proposalOpVotes.get(proposal.id)?.get(opAddr) || null;
      const didVote = Boolean(opEntry);
      const hasProposalHeight = proposal.firstVoteHeight > 0;
      const activeAtLaunch = tenure.hasActiveTenure
        && hasProposalHeight
        && tenure.minActiveHeight <= proposal.firstVoteHeight;
      const existedAtLaunch = Number.isFinite(tenure.minKnownHeight)
        && hasProposalHeight
        && tenure.minKnownHeight <= proposal.firstVoteHeight;

      // Eligible if:
      // 1) Continuously active when proposal went live (minActiveHeight <= firstVoteHeight), OR
      // 2) Actually voted on it AND already existed before launch (handles veteran re-churns), OR
      // 3) No active-height metadata available at all (legacy/non-active fallback) and operator voted.
      const eligible = activeAtLaunch
        || (didVote && (existedAtLaunch || !tenure.hasActiveTenure || !hasProposalHeight));

      // Count operator nodes active at proposal launch (union of currently active nodes whose
      // tenure started on/before launch and any active nodes that actually voted on the proposal).
      const eligibleNodeSet = new Set(opEntry ? opEntry.voterNodes : []);
      for (const activeNode of opActiveNodes.get(opAddr) || []) {
        if (!hasProposalHeight || activeNode.activeBlockHeight === 0 || activeNode.activeBlockHeight <= proposal.firstVoteHeight) {
          eligibleNodeSet.add(activeNode.nodeAddress);
        }
      }
      const nodesEligible = eligibleNodeSet.size;

      if (eligible) {
        const sub = subAcc[proposal.subtype];
        if (didVote) {
          votedCount += 1;
          delays.push(opEntry.delayMs);
          votedDelays.push(opEntry.delayMs);
          sub.voted += 1;
          sub.delays.push(opEntry.delayMs);
          if (includeProposalDetails) {
            proposalsDetail[proposal.id] = {
              status: 'voted',
              eligible: true,
              delay_ms: opEntry.delayMs,
              penalty_ms: null,
              nodes_voted: opEntry.nodesVoted,
              nodes_eligible: nodesEligible,
              voted_at: new Date(opEntry.timeMs).toISOString(),
              vote_value: opEntry.voteValue
            };
          }
        } else {
          missedCount += 1;
          delays.push(proposal.missedPenaltyMs);
          sub.missed += 1;
          sub.delays.push(proposal.missedPenaltyMs);
          if (includeProposalDetails) {
            proposalsDetail[proposal.id] = {
              status: 'missed',
              eligible: true,
              delay_ms: null,
              penalty_ms: proposal.missedPenaltyMs,
              nodes_voted: 0,
              nodes_eligible: nodesEligible,
              voted_at: null,
              vote_value: null
            };
          }
        }
      } else if (includeProposalDetails) {
        proposalsDetail[proposal.id] = didVote
          ? {
            status: 'pre-active-voted',
            eligible: false,
            delay_ms: opEntry.delayMs,
            penalty_ms: null,
            nodes_voted: opEntry.nodesVoted,
            nodes_eligible: nodesEligible,
            voted_at: new Date(opEntry.timeMs).toISOString(),
            vote_value: opEntry.voteValue
          }
          : {
            status: 'not-active',
            eligible: false,
            delay_ms: null,
            penalty_ms: null,
            nodes_voted: 0,
            nodes_eligible: 0,
            voted_at: null,
            vote_value: null
          };
      }
    }

    const eligibleCount = votedCount + missedCount;
    if (eligibleCount === 0 && Object.keys(proposalsDetail).length === 0) continue;

    const bySubtype = Object.fromEntries(
      ['upgrade', 'adr', 'economic', 'version'].map((st) => {
        const s = subAcc[st];
        const sortedSub = [...s.delays].sort((a, b) => a - b);
        return [st, {
          count: s.voted,
          missed: s.missed,
          eligible: s.voted + s.missed,
          avg_ms: meanOf(sortedSub),
          median_ms: medianOf(sortedSub)
        }];
      })
    );

    byOperator[opAddr] = summarizeDelays(
      delays,
      votedDelays,
      votedCount,
      missedCount,
      eligibleCount,
      trackedProposals,
      {
        by_subtype: bySubtype,
        ...(includeProposalDetails ? { proposals: proposalsDetail } : {})
      }
    );
  }

  const proposals = qualifiedProposals.map((proposal) => ({
    id: proposal.id,
    key: proposal.key,
    label: proposal.label,
    subtype: proposal.subtype,
    value: proposal.value,
    node_count: proposal.nodeCount,
    passed: proposal.passed,
    passed_at: proposal.passedAt,
    first_vote_height: proposal.firstVoteHeight,
    first_vote_at: proposal.firstVoteAt,
    last_vote_at: proposal.lastVoteAt,
    missed_penalty_ms: proposal.missedPenaltyMs
  }));

  return {
    methodology_version: CONSENSUS_RESPONSE_METHODOLOGY_VERSION,
    min_nodes: safeMinNodes,
    missed_penalty_rule: 'until-passed-or-uncapped',
    tracked_proposals: trackedProposals,
    breakdown,
    proposals,
    by_operator: byOperator,
    by_node: byNode
  };
}

export function formatVoteResponseDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms)) || Number(ms) < 0) {
    return '—';
  }
  const value = Number(ms);
  const minutes = value / 60_000;
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hours = value / 3_600_000;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  const days = hours / 24;
  return `${days.toFixed(1)}d`;
}
