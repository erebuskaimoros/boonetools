/**
 * Pure THORChain Nodes dashboard model.
 *
 * Transforms cached BooneTools `/network-snapshot` + `/status-live` + `ip-info.json`
 * + SSE chain heads into normalized validator rows, churn in/out bond forecasts,
 * version rollout & ISP/country decentralization summaries, and dual chain
 * (observer + Bifrost scanner) health indicators.
 */

import { COUNTRY_EMOJI, getIspLogoPath } from '../constants/isp.js';
import { normalizeAsset } from '../utils/blockchain.js';
import {
  DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS,
  estimateTargetHeightCountdown,
  formatCountdownTimer as sharedFormatCountdownTimer,
  resolveObservedBlockTimeSeconds
} from '../../../shared/thorchain-block-time.js';

export const BLOCKS_PER_DAY = 14_400;
export const DEFAULT_SECONDS_PER_BLOCK = DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS;
export const SECONDS_PER_YEAR = 365.25 * 86_400;
export const BRUNE_CONTRACT_ADDRESS = 'thor1enhmz57mpn4umspa8hqgqwwqpe02q4hpqmqr0k2zftxr8fu3nxmqjy3tqx';

export const CENSOR_FLAGGED_OPERATORS = Object.freeze({
  thor1tfm4q8u57qzsznpvh02s8j483aga63cl02k6jt: Object.freeze({
    label: 'CENSOR',
    shortOp: 'k6jt',
    date: '2026-11-18',
    timeUtc: '13:58 UTC',
    mimirKey: 'HALTETHTRADING',
    nodesVoted: 6,
    detail: 'Coordinated HALTETHTRADING=1 vote on Nov 18, 2026 (6 nodes at 13:58 UTC).',
    tooltip: 'Voted against permissionless THORChain — coordinated HALTETHTRADING=1 vote on Nov 18, 2026 (6 nodes at 13:58 UTC)'
  }),
  thor169wy974lr2c8gsesgv4jjf7z6czgge5pfa75l6: Object.freeze({
    label: 'CENSOR',
    shortOp: '75l6',
    date: '2026-11-18',
    timeUtc: '13:58 UTC',
    mimirKey: 'HALTETHTRADING',
    nodesVoted: 1,
    detail: 'Voted to censor the 2025 Bybit hack (Feb–Mar 2025) and joined the coordinated HALTETHTRADING=1 vote on Nov 18, 2026 (1 node at 13:58 UTC).',
    tooltip: 'Voted against permissionless THORChain — voted to censor the 2025 Bybit hack (Feb–Mar 2025) and joined the coordinated HALTETHTRADING=1 vote on Nov 18, 2026 (1 node at 13:58 UTC)'
  }),
  thor16sa3k77lffrdqm854djjr9lgzv777sadrhpgtt: Object.freeze({
    label: 'CENSOR',
    shortOp: 'pgtt',
    date: '2026-11-18',
    timeUtc: '13:59 UTC',
    mimirKey: 'HALTETHTRADING',
    nodesVoted: 1,
    detail: 'Voted to censor the 2025 Bybit hack (Feb–Mar 2025) and joined the coordinated HALTETHTRADING=1 vote on Nov 18, 2026 (1 node at 13:59 UTC).',
    tooltip: 'Voted against permissionless THORChain — voted to censor the 2025 Bybit hack (Feb–Mar 2025) and joined the coordinated HALTETHTRADING=1 vote on Nov 18, 2026 (1 node at 13:59 UTC)'
  }),
  thor1k8kmz5h7dfjthp56dducr9yxq4jjg9teju3n3a: Object.freeze({
    label: 'CENSOR',
    shortOp: '3n3a',
    date: '2025-02-27',
    timeUtc: 'Feb–Mar 2025',
    mimirKey: 'HALTETHTRADING',
    nodesVoted: 1,
    detail: 'Voted to censor the 2025 Bybit hack (Feb–Mar 2025).',
    tooltip: 'Voted against permissionless THORChain — voted to censor the 2025 Bybit hack (Feb–Mar 2025)'
  }),
  thor1szt0v993la56rv2q05shjpur8pkjhgnnrdn8ln: Object.freeze({
    label: 'CENSOR',
    shortOp: 'n8ln',
    date: '2026-11-11',
    timeUtc: '00:09 UTC',
    mimirKey: 'HALTETHTRADING',
    nodesVoted: 1,
    detail: 'Voted HALTTRADING=1, HALTETHTRADING=1, and multi-chain halt mimirs across Nov 11–23, 2026 (1 node).',
    tooltip: 'Voted against permissionless THORChain — voted HALTTRADING=1, HALTETHTRADING=1, and multi-chain halt mimirs across Nov 11–23, 2026 (1 node)'
  })
});

export const CENSOR_BP_DUST_THRESHOLD_RUNE = 10;

export function getOperatorCensorFlag(operatorAddress) {
  const key = String(operatorAddress || '').trim().toLowerCase();
  return CENSOR_FLAGGED_OPERATORS[key] || null;
}

/**
 * Checks whether any supplied THOR address is a censor-flagged operator
 * address (blocked unconditionally, regardless of node status) or an active
 * non-dust bond provider on a censor-flagged node.
 *
 * Standby/Disabled nodes and sub-threshold leftover unbond dust (< 10 RUNE)
 * are ignored for non-operator BPs so ex-BPs and dust wallets are not blocked.
 */
export function findActiveCensorBondExposure(addresses, nodes = [], { minBondRune = CENSOR_BP_DUST_THRESHOLD_RUNE } = {}) {
  const rawList = Array.isArray(addresses) ? addresses : [addresses];
  const targetByLower = new Map();
  for (const item of rawList) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (!targetByLower.has(lower)) targetByLower.set(lower, trimmed);
  }
  if (!targetByLower.size) return null;

  const minRune = Number.isFinite(Number(minBondRune)) && Number(minBondRune) >= 0
    ? Number(minBondRune)
    : CENSOR_BP_DUST_THRESHOLD_RUNE;

  const perAddress = new Map();
  const ensureEntry = (lower) => {
    let entry = perAddress.get(lower);
    if (!entry) {
      const original = targetByLower.get(lower) || lower;
      entry = {
        address: original,
        shortAddress: shortAddress(lower, 4),
        totalCensorBondRune: 0,
        isCensorOperator: false,
        operatorsMap: new Map()
      };
      perAddress.set(lower, entry);
    }
    return entry;
  };

  // Flagged censor operator addresses are always blocked, even if their nodes
  // are Standby/Disabled or the node list has not been loaded yet.
  for (const lower of targetByLower.keys()) {
    const directFlag = getOperatorCensorFlag(lower);
    if (!directFlag) continue;
    const entry = ensureEntry(lower);
    entry.isCensorOperator = true;
    entry.operatorsMap.set(lower, {
      operatorAddress: lower,
      shortOp: directFlag.shortOp,
      flag: directFlag,
      nodes: []
    });
  }

  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (String(node?.status || '').toLowerCase() !== 'active') continue;
    const opAddress = String(node?.node_operator_address || '').trim();
    const flag = getOperatorCensorFlag(opAddress);
    if (!flag) continue;
    const opLower = opAddress.toLowerCase();
    const nodeAddress = String(node?.node_address || '').trim();
    const shortNode = shortAddress(nodeAddress, 4);

    if (targetByLower.has(opLower)) {
      const entry = ensureEntry(opLower);
      entry.isCensorOperator = true;
      let opEntry = entry.operatorsMap.get(opLower);
      if (!opEntry) {
        opEntry = { operatorAddress: opAddress, shortOp: flag.shortOp, flag, nodes: [] };
        entry.operatorsMap.set(opLower, opEntry);
      }
      if (!opEntry.nodes.some((n) => n.nodeAddress.toLowerCase() === nodeAddress.toLowerCase())) {
        opEntry.nodes.push({ nodeAddress, shortNode, bondRune: 0 });
      }
    }

    const providers = Array.isArray(node?.bond_providers?.providers) ? node.bond_providers.providers : [];
    for (const provider of providers) {
      const bpLower = String(provider?.bond_address || '').trim().toLowerCase();
      if (!bpLower || !targetByLower.has(bpLower)) continue;
      const bondRune = e8ToRune(provider?.bond);
      if (!(bondRune > 0)) continue;
      const entry = ensureEntry(bpLower);
      entry.totalCensorBondRune += bondRune;
      let opEntry = entry.operatorsMap.get(opLower);
      if (!opEntry) {
        opEntry = { operatorAddress: opAddress, shortOp: flag.shortOp, flag, nodes: [] };
        entry.operatorsMap.set(opLower, opEntry);
      }
      const existingNode = opEntry.nodes.find((n) => n.nodeAddress.toLowerCase() === nodeAddress.toLowerCase());
      if (existingNode) {
        existingNode.bondRune += bondRune;
      } else {
        opEntry.nodes.push({ nodeAddress, shortNode, bondRune });
      }
    }
  }

  const blockedAddresses = [];
  const uniqueOps = new Map();
  const uniqueNodes = new Map();

  for (const entry of perAddress.values()) {
    if (!entry.isCensorOperator && entry.totalCensorBondRune < minRune) continue;
    const operators = [...entry.operatorsMap.values()]
      .map((op) => ({
        ...op,
        nodes: op.nodes.filter((n) => entry.isCensorOperator || n.bondRune >= minRune || entry.totalCensorBondRune >= minRune)
      }))
      .sort((a, b) => a.shortOp.localeCompare(b.shortOp));
    blockedAddresses.push({
      address: entry.address,
      shortAddress: entry.shortAddress,
      totalCensorBondRune: entry.totalCensorBondRune,
      isCensorOperator: entry.isCensorOperator,
      operators
    });
    for (const op of operators) {
      const opKey = op.operatorAddress.toLowerCase();
      if (!uniqueOps.has(opKey)) {
        uniqueOps.set(opKey, {
          operatorAddress: op.operatorAddress,
          shortOp: op.shortOp,
          flag: op.flag,
          nodes: new Map()
        });
      }
      const aggOp = uniqueOps.get(opKey);
      for (const n of op.nodes) {
        const nKey = n.nodeAddress.toLowerCase();
        if (!aggOp.nodes.has(nKey)) aggOp.nodes.set(nKey, { nodeAddress: n.nodeAddress, shortNode: n.shortNode });
        if (!uniqueNodes.has(nKey)) {
          uniqueNodes.set(nKey, {
            nodeAddress: n.nodeAddress,
            shortNode: n.shortNode,
            operatorAddress: op.operatorAddress,
            shortOp: op.shortOp
          });
        }
      }
    }
  }

  if (!blockedAddresses.length) return null;

  return {
    minBondRune: minRune,
    hasDirectCensorOperator: blockedAddresses.some((a) => a.isCensorOperator),
    isOperatorOnly: blockedAddresses.every((a) => a.isCensorOperator),
    blockedAddresses,
    operators: [...uniqueOps.values()]
      .map((op) => ({
        operatorAddress: op.operatorAddress,
        shortOp: op.shortOp,
        flag: op.flag,
        nodes: [...op.nodes.values()].sort((a, b) => a.shortNode.localeCompare(b.shortNode))
      }))
      .sort((a, b) => a.shortOp.localeCompare(b.shortOp)),
    nodes: [...uniqueNodes.values()].sort((a, b) => a.shortNode.localeCompare(b.shortNode))
  };
}

export const NODE_TABS = Object.freeze([
  { id: 'active', label: 'ACTIVE' },
  { id: 'eligible', label: 'ELIGIBLE' },
  { id: 'standby', label: 'STANDBY' },
  { id: 'whitelisted', label: 'WHITELISTED' },
  { id: 'disabled', label: 'DISABLED' },
  { id: 'all', label: 'ALL' }
]);

export const QUICK_FILTERS = Object.freeze([
  { id: 'all', label: 'ALL' },
  { id: 'starred', label: 'STARRED' },
  { id: 'churn', label: 'CHURN' },
  { id: 'runebond', label: 'RUNEBOND' },
  { id: 'brune', label: 'bRUNE' },
  { id: 'lagging', label: 'SYNC / BFR' },
  { id: 'jailed', label: 'JAILED' },
  { id: 'outdated', label: 'OUTDATED VER' }
]);

function toFiniteNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : fallback;
}

function e8ToRune(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num / 1e8 : 0;
}

export function shortAddress(address, chars = 4) {
  const str = String(address || '').trim();
  if (!str) return '—';
  return str.length <= chars ? str : str.slice(-chars);
}

export function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Collapse noisy ISP legal-entity variants into clean cloud/host groups for
 * decentralization breakdown while retaining full raw ISP string per node.
 */
export function normalizeIspGroup(isp) {
  const raw = String(isp || '').trim();
  if (!raw) return 'Unknown';
  const lower = raw.toLowerCase();
  if (lower.includes('amazon') || lower.includes('aws')) return 'AWS';
  if (lower.includes('hetzner')) return 'Hetzner';
  if (lower.includes('digitalocean')) return 'DigitalOcean';
  if (lower.includes('ovh') || lower.includes('online s.a.s')) return 'OVH';
  if (lower.includes('google')) return 'Google Cloud';
  if (lower.includes('microsoft') || lower.includes('azure')) return 'Azure';
  if (lower.includes('leaseweb')) return 'Leaseweb';
  if (lower.includes('hostinger')) return 'Hostinger';
  if (lower.includes('vultr') || lower.includes('choopa') || lower.includes('constant company') || lower.includes('zenlayer')) return 'Vultr';
  if (lower.includes('mevspace') || lower.includes('cloudzy')) return 'Cloudzy';
  if (lower.includes('akamai') || lower.includes('linode')) return 'Akamai / Linode';
  if (lower.includes('datacamp')) return 'Datacamp';
  if (lower.includes('ionos') || lower.includes('1&1') || lower.includes('level 3')) return 'IONOS';
  if (lower.includes('contabo')) return 'Contabo';
  if (lower.includes('cherry servers')) return 'Cherry Servers';
  if (lower.includes('lifeincloud')) return 'LifeinCloud';
  if (lower.includes('firstcolo')) return 'firstcolo';
  return raw.length > 22 ? `${raw.slice(0, 21)}…` : raw;
}

export function resolveCountryFlag(countryCode) {
  const code = String(countryCode || '').trim().toUpperCase();
  if (!code) return '';
  if (COUNTRY_EMOJI[code]) return COUNTRY_EMOJI[code];
  if (/^[A-Z]{2}$/.test(code)) {
    return String.fromCodePoint(
      0x1F1E6 + (code.charCodeAt(0) - 65),
      0x1F1E6 + (code.charCodeAt(1) - 65)
    );
  }
  return code;
}

export function resolveGovernanceParams(mimir = {}, constants = {}) {
  const intConst = constants?.int_64_values || {};
  const mimirNum = (key) => {
    const val = mimir?.[key];
    if (val === undefined || val === null || val === '') return null;
    const parsed = Number(val);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };
  const constNum = (key, fallback) => {
    const val = intConst?.[key];
    const parsed = Number(val);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };

  const minBondE8 = mimirNum('MINIMUMBONDINRUNE') ?? constNum('MinimumBondInRune', 30_000_000_000_000);
  const churnInterval = mimirNum('CHURNINTERVAL') ?? constNum('ChurnInterval', 43_200);
  const desiredValidatorSet = mimirNum('DESIREDVALIDATORSET') ?? constNum('DesiredValidatorSet', 120);
  const rawNewNodes = mimirNum('NUMBEROFNEWNODESPERCHURN') ?? constNum('NumberOfNewNodesPerChurn', 1);
  const newNodesPerChurn = rawNewNodes > 0 ? rawNewNodes : 1;
  const badValidatorRedline = mimirNum('BADVALIDATORREDLINE') ?? constNum('BadValidatorRedline', 3);
  const minSlashPointsForBadValidator = mimirNum('MINSLASHPOINTSFORBADVALIDATOR') ?? constNum('MinSlashPointsForBadValidator', 100);
  const maxNodeToChurnOutForLowVersion = mimirNum('MAXNODETOCHURNOUTFORLOWVERSION') ?? constNum('MaxNodeToChurnOutForLowVersion', 1);
  const churnOutForLowVersionBlocks = mimirNum('CHURNOUTFORLOWVERSIONBLOCKS') ?? constNum('ChurnOutForLowVersionBlocks', 21_600);
  const missingBlockChurnOut = mimirNum('MISSINGBLOCKCHURNOUT') ?? constNum('MissingBlockChurnOut', 0);
  const maxMissingBlockChurnOut = mimirNum('MAXMISSINGBLOCKCHURNOUT') ?? constNum('MaxMissingBlockChurnOut', 0);
  const minimumNodesForBFT = constNum('MinimumNodesForBFT', 4);
  const maxBondProviders = mimirNum('MAXBONDPROVIDERS') ?? constNum('MaxBondProviders', 100);
  const haltChurningVal = mimirNum('HALTCHURNING') ?? 0;
  const pauseChurnOnSigningHalt = mimirNum('PAUSECHURNONSIGNINGHALT') ?? constNum('PauseChurnOnSigningHalt', 0);

  return {
    minimumBondE8: minBondE8,
    minimumBondRune: minBondE8 / 1e8,
    churnInterval,
    desiredValidatorSet,
    newNodesPerChurn,
    badValidatorRedline,
    minSlashPointsForBadValidator,
    maxNodeToChurnOutForLowVersion,
    churnOutForLowVersionBlocks,
    missingBlockChurnOut,
    maxMissingBlockChurnOut,
    minimumNodesForBFT,
    maxBondProviders,
    haltChurning: haltChurningVal >= 1,
    pauseChurnOnSigningHalt
  };
}

/**
 * THORChain hard bond cap / Max Effective Bond:
 * Sort active bonds ascending; bottom 2/3 determines effective security bond,
 * and the bond at the 2/3 threshold (index floor(n * 2 / 3) - 1) is the
 * maximum effective bond cap that earns rewards.
 */
export function resolveEffectiveBondCap(activeBondValuesRune) {
  const sorted = (activeBondValuesRune || [])
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (sorted.length === 0) {
    return { maxEffectiveBondRune: 0, effectiveSecurityBondRune: 0, medianBondRune: 0, averageBondRune: 0, minBondRune: 0, maxBondRune: 0 };
  }
  const bottomTwoThirdsCount = Math.max(1, Math.floor((sorted.length * 2) / 3));
  const maxEffectiveBondRune = sorted[Math.min(sorted.length - 1, bottomTwoThirdsCount - 1)];
  const effectiveSecurityBondRune = sorted
    .slice(0, bottomTwoThirdsCount)
    .reduce((sum, v) => sum + v, 0);
  const total = sorted.reduce((sum, v) => sum + v, 0);
  const mid = Math.floor(sorted.length / 2);
  const medianBondRune = sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];

  return {
    maxEffectiveBondRune,
    effectiveSecurityBondRune,
    medianBondRune,
    averageBondRune: total / sorted.length,
    minBondRune: sorted[0],
    maxBondRune: sorted[sorted.length - 1]
  };
}

/**
 * Exact ThorNode `findMaxAbleToLeave` (x/thorchain/manager_validator.go):
 * never remove more than 1/3rd of active validators or drop below BFT floor (4).
 */
export function findMaxAbleToLeave(count) {
  if (count <= 0) return 0;
  const majority = Math.floor((count * 2) / 3) + 1;
  let max = count - majority;
  if (count - max < 4) {
    max = Math.max(0, count - 4);
  }
  return max;
}

function getChurnLeaveScore(currentHeight, lastChurnHeight, slashPoints) {
  const elapsed = BigInt(Math.max(1, currentHeight > lastChurnHeight ? currentHeight - lastChurnHeight : 1));
  const base = elapsed * 100_000_000n;
  const sp = BigInt(Math.max(0, Math.round(toFiniteNumber(slashPoints, 0))));
  return sp === 0n ? base : base / sp;
}

/**
 * Exact ThorNode `churnInner` + `nextVaultNodeAccounts` simulation
 * (x/thorchain/manager_validator_current.go, v3.18.0+ including commit 50592ec4a0):
 *  0) clearLeaveScores: preserve forced_to_leave & requested_to_leave
 *  1) markBadActor: score = ((height - lastChurn) * 1e8) / slashPts; mark redline or worst
 *  2) markLowBondActor: ONLY once active set is at capacity (active >= DesiredValidatorSet)
 *  3) markLowVersionValidators: active version < version.next after ChurnOutForLowVersionBlocks
 *  4) markOldActor: lowest status_since among unmarked active validators
 *  5) markMissingActors: missing_blocks > MissingBlockChurnOut (up to MaxMissingBlockChurnOut)
 *  6) nextVaultNodeAccounts: BFT removal cap + join limit = toRemove + NumberOfNewNodesPerChurn
 */
function computeChurnForecast({
  rawActiveNodes,
  eligibleSorted,
  governance,
  currentHeight,
  lastChurnHeight,
  version
}) {
  const flagsByAddress = new Map();
  const leaveScoreByAddress = new Map();
  const activeByAddress = new Map();

  for (const node of rawActiveNodes) {
    if (node?.node_address) activeByAddress.set(node.node_address, node);
  }

  const addFlag = (addr, code, label) => {
    if (!flagsByAddress.has(addr)) flagsByAddress.set(addr, []);
    flagsByAddress.get(addr).push({ code, label });
  };

  const markNode = (node, code, label) => {
    if (!node?.node_address) return false;
    if (leaveScoreByAddress.has(node.node_address)) return false;
    const score = getChurnLeaveScore(currentHeight, lastChurnHeight, node.slash_points);
    leaveScoreByAddress.set(node.node_address, score > 0n ? score : 1n);
    addFlag(node.node_address, code, label);
    return true;
  };

  // Step 0: clearLeaveScores preserves forced_to_leave and requested_to_leave
  for (const node of rawActiveNodes) {
    if (!node?.node_address) continue;
    if (node.forced_to_leave || node.requested_to_leave) {
      const score = getChurnLeaveScore(currentHeight, lastChurnHeight, node.slash_points);
      leaveScoreByAddress.set(node.node_address, score > 0n ? score : 1n);
      if (node.forced_to_leave) addFlag(node.node_address, 'FORCED', 'Forced to leave (banned)');
      if (node.requested_to_leave) addFlag(node.node_address, 'LEAVE', 'Requested to leave');
    }
  }

  // Step 1: markBadActor
  const badMetaByAddress = new Map();
  if (governance.badValidatorRedline > 0 && rawActiveNodes.length > 0) {
    const activeSlashValues = rawActiveNodes.map((n) => Math.max(0, Math.round(toFiniteNumber(n.slash_points, 0))));
    const avgSlashPoints = activeSlashValues.reduce((sum, v) => sum + v, 0) / rawActiveNodes.length;
    const slashOrder = [...rawActiveNodes]
      .sort((a, b) => toFiniteNumber(b.slash_points, 0) - toFiniteNumber(a.slash_points, 0));
    const slashRankByAddr = new Map();
    slashOrder.forEach((n, idx) => {
      if (n?.node_address) slashRankByAddr.set(n.node_address, idx + 1);
    });

    const tracker = [];
    let totalScore = 0n;
    for (const node of rawActiveNodes) {
      const sp = Math.round(toFiniteNumber(node.slash_points, 0));
      if (sp <= governance.minSlashPointsForBadValidator) continue;
      const score = getChurnLeaveScore(currentHeight, lastChurnHeight, sp);
      totalScore += score;
      tracker.push({ score, sp, node });
    }
    if (tracker.length > 0) {
      tracker.sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : 0));
      const avgScore = totalScore / BigInt(rawActiveNodes.length);
      const redline = avgScore / BigInt(governance.badValidatorRedline);
      const crossed = tracker.filter((t) => t.score <= redline);
      const badList = crossed.length > 0 ? crossed : [tracker[0]];
      const reason = crossed.length > 0
        ? 'Crossed bad validator slash redline'
        : 'Worst slash score in active set';
      for (const item of badList) {
        if (markNode(item.node, 'BAD', reason)) {
          badMetaByAddress.set(item.node.node_address, {
            crossedRedline: crossed.length > 0,
            slashPoints: item.sp,
            avgSlashPoints: Math.round(avgSlashPoints),
            slashMultiplier: avgSlashPoints > 0 ? item.sp / avgSlashPoints : null,
            slashRank: slashRankByAddr.get(item.node.node_address) || 1,
            activeCount: rawActiveNodes.length,
            score: item.score.toString(),
            redline: redline.toString(),
            redlineDivisor: governance.badValidatorRedline
          });
        }
      }
    }
  }

  // Step 2: markLowBondActor — ONLY when active set is at capacity (>= DesiredValidatorSet)
  const lowBondChurnActive = governance.desiredValidatorSet <= 0
    || rawActiveNodes.length >= governance.desiredValidatorSet;
  if (lowBondChurnActive) {
    let lowestNode = null;
    let lowestBond = Infinity;
    for (const node of rawActiveNodes) {
      if (!node?.node_address || leaveScoreByAddress.has(node.node_address)) continue;
      const bond = toFiniteNumber(node.total_bond, Number.MAX_SAFE_INTEGER);
      if (lowestNode === null || bond < lowestBond) {
        lowestNode = node;
        lowestBond = bond;
      }
    }
    if (lowestNode) {
      markNode(lowestNode, 'LOW', 'Lowest bond in active set (at capacity)');
    }
  }

  // Step 3: markLowVersionValidators
  const minJoinVersion = String(version?.next || '').trim();
  const minJoinLastHeight = toPositiveInt(version?.next_since_height, 0);
  const lowVersionGraceElapsed = Boolean(minJoinVersion)
    && governance.maxNodeToChurnOutForLowVersion > 0
    && currentHeight >= minJoinLastHeight + governance.churnOutForLowVersionBlocks;
  if (lowVersionGraceElapsed) {
    let markedLowVer = 0;
    for (const node of rawActiveNodes) {
      if (markedLowVer >= governance.maxNodeToChurnOutForLowVersion) break;
      if (!node?.node_address || leaveScoreByAddress.has(node.node_address)) continue;
      const ver = String(node.version || '').trim();
      if (ver && compareSemver(ver, minJoinVersion) < 0) {
        if (markNode(node, 'VER', `Version ${ver} below min join v${minJoinVersion}`)) {
          markedLowVer += 1;
        }
      }
    }
  }

  // Step 4: markOldActor (lowest status_since among unmarked active validators)
  let oldestNode = null;
  let oldestHeight = currentHeight > 0 ? currentHeight : Number.MAX_SAFE_INTEGER;
  for (const node of rawActiveNodes) {
    if (!node?.node_address || leaveScoreByAddress.has(node.node_address)) continue;
    const since = toPositiveInt(node.status_since, 0) || toPositiveInt(node.active_block_height, 0);
    if (since > 0 && since < oldestHeight) {
      oldestHeight = since;
      oldestNode = node;
    }
  }
  if (oldestNode) {
    markNode(oldestNode, 'OLD', 'Oldest active validator (status_since)');
  }

  // Step 5: markMissingActors
  if (governance.missingBlockChurnOut > 0 && governance.maxMissingBlockChurnOut > 0) {
    const byMissing = [...rawActiveNodes].sort(
      (a, b) => toFiniteNumber(b.missing_blocks, 0) - toFiniteNumber(a.missing_blocks, 0)
    );
    let markedMissing = 0;
    for (const node of byMissing) {
      if (markedMissing >= governance.maxMissingBlockChurnOut) break;
      if (!node?.node_address || leaveScoreByAddress.has(node.node_address)) continue;
      const missed = toFiniteNumber(node.missing_blocks, 0);
      if (missed > governance.missingBlockChurnOut) {
        if (markNode(node, 'MISS', `Missed ${missed} blocks (limit ${governance.missingBlockChurnOut})`)) {
          markedMissing += 1;
        }
      }
    }
  }

  // Step 6: nextVaultNodeAccounts — sort marked by Forced -> Requested -> LeaveScore asc
  const markedNodes = [...leaveScoreByAddress.keys()]
    .map((addr) => activeByAddress.get(addr))
    .filter(Boolean)
    .sort((a, b) => {
      if (Boolean(a.forced_to_leave) !== Boolean(b.forced_to_leave)) return a.forced_to_leave ? -1 : 1;
      if (Boolean(a.requested_to_leave) !== Boolean(b.requested_to_leave)) return a.requested_to_leave ? -1 : 1;
      const sa = leaveScoreByAddress.get(a.node_address) || 0n;
      const sb = leaveScoreByAddress.get(b.node_address) || 0n;
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    });

  const maxRemove = findMaxAbleToLeave(rawActiveNodes.length);
  let toRemove = 0;
  if (markedNodes.length > 0) {
    if (maxRemove === 0) {
      if (markedNodes[0].forced_to_leave || markedNodes[0].requested_to_leave) {
        toRemove = 1;
      }
    } else {
      toRemove = Math.min(markedNodes.length, maxRemove);
    }
  }

  const leavingAddressSet = new Set(markedNodes.slice(0, toRemove).map((n) => n.node_address));
  const remainingActive = Math.max(0, rawActiveNodes.length - toRemove);
  let joinLimit = toRemove + governance.newNodesPerChurn;
  if (remainingActive + joinLimit < governance.minimumNodesForBFT) {
    joinLimit = governance.minimumNodesForBFT - remainingActive;
  }
  const capacitySlots = governance.desiredValidatorSet > 0
    ? Math.max(0, governance.desiredValidatorSet - remainingActive)
    : joinLimit;
  const availableSpots = Math.max(0, Math.min(joinLimit, capacitySlots));

  const enteringRankMap = new Map();
  eligibleSorted.slice(0, availableSpots).forEach((entry, idx) => {
    enteringRankMap.set(entry.node.node_address, idx + 1);
  });

  return {
    flagsByAddress,
    badMetaByAddress,
    leavingAddressSet,
    enteringRankMap,
    availableSpots,
    maxRemove,
    lowBondChurnActive
  };
}

function resolveCurrentHead(snapshot, statusLive, liveHead, nowMs) {
  const headHeight = toPositiveInt(liveHead?.height);
  const headTimeMs = toFiniteNumber(liveHead?.time_ms, 0)
    || (liveHead?.time ? Date.parse(liveHead.time) : 0);
  const statusHeight = toPositiveInt(statusLive?.network?.height);
  const statusTimeMs = statusLive?.network?.consensus?.last_block_at
    ? Date.parse(statusLive.network.consensus.last_block_at)
    : (statusLive?.as_of ? Date.parse(statusLive.as_of) : 0);
  const lastblockList = Array.isArray(snapshot?.lastblock) ? snapshot.lastblock : [];
  let snapshotHeight = 0;
  for (const row of lastblockList) {
    const h = toPositiveInt(row?.thorchain);
    if (h > snapshotHeight) snapshotHeight = h;
  }
  const metaHeight = toPositiveInt(snapshot?.field_meta?.lastblock?.observed_source_height);
  const bestSnapshotHeight = Math.max(snapshotHeight, metaHeight, 0);
  const snapshotTimeMs = snapshot?.field_meta?.lastblock?.fetched_at
    ? Date.parse(snapshot.field_meta.lastblock.fetched_at)
    : (snapshot?.as_of ? Date.parse(snapshot.as_of) : 0);

  const currentHeight = Math.max(headHeight, statusHeight, bestSnapshotHeight, 0);
  let anchorTimeMs = nowMs;
  if (currentHeight > 0) {
    if (headHeight >= currentHeight && Number.isFinite(headTimeMs) && headTimeMs > 0) {
      anchorTimeMs = headTimeMs;
    } else if (statusHeight >= currentHeight && Number.isFinite(statusTimeMs) && statusTimeMs > 0) {
      anchorTimeMs = statusTimeMs;
    } else if (bestSnapshotHeight >= currentHeight && Number.isFinite(snapshotTimeMs) && snapshotTimeMs > 0) {
      anchorTimeMs = snapshotTimeMs;
    }
  }
  return { currentHeight, anchorTimeMs };
}

function resolveChurnSummary({ snapshot, statusLive, currentHeight, anchorTimeMs, governance, nowMs }) {
  const statusChurn = statusLive?.churn || null;
  const churns = Array.isArray(snapshot?.churns) ? snapshot.churns : [];
  const latestChurn = churns[0] || null;
  const effectiveAnchorMs = toFiniteNumber(anchorTimeMs, 0) || nowMs;

  const lastChurnHeight = toPositiveInt(statusChurn?.lastChurnHeight)
    || toPositiveInt(latestChurn?.height)
    || 0;
  const lastChurnMs = toFiniteNumber(statusChurn?.lastChurnTimestampMs, 0)
    || (latestChurn?.date ? Math.floor(Number(latestChurn.date) / 1e6) : 0);
  const churnTimestampEstimated = Boolean(statusChurn?.estimated && !latestChurn?.date);

  const churnInterval = toPositiveInt(statusChurn?.churnIntervalBlocks)
    || governance.churnInterval
    || 43_200;

  const nextChurnHeight = toPositiveInt(statusChurn?.nextChurnHeight)
    || toPositiveInt(snapshot?.network?.next_churn_height)
    || (lastChurnHeight > 0 ? lastChurnHeight + churnInterval : 0);

  const vaultsMigrating = Boolean(snapshot?.network?.vaults_migrating);
  const mimirByKey = new Map(
    Object.entries(snapshot?.mimir || {}).map(([key, value]) => [key.toUpperCase(), Number(value)])
  );
  const isMimirHeightActive = (val) => Number.isFinite(val) && val > 0 && (currentHeight <= 0 || val <= currentHeight);
  const fallbackSigningGlobal = isMimirHeightActive(mimirByKey.get('HALTSIGNING'));
  const fallbackSigningChains = [...new Set(
    (Array.isArray(snapshot?.inbound_addresses) ? snapshot.inbound_addresses : [])
      .map((entry) => String(entry?.chain || '').trim().toUpperCase())
      .filter((chain) => chain && chain !== 'THOR')
  )].filter((chain) => isMimirHeightActive(mimirByKey.get(`HALTSIGNING${chain}`))).sort();
  const fallbackPausedBySigningHalt = (governance.pauseChurnOnSigningHalt || 0) > 0
    && !vaultsMigrating
    && (fallbackSigningGlobal || fallbackSigningChains.length > 0);
  const pausedBySigningHalt = statusChurn?.pausedBySigningHalt !== undefined
    ? Boolean(statusChurn.pausedBySigningHalt)
    : fallbackPausedBySigningHalt;
  const isPaused = Boolean(governance.haltChurning || statusChurn?.isPaused || pausedBySigningHalt);

  const elapsedBlocks = lastChurnHeight > 0 && currentHeight > lastChurnHeight
    ? currentHeight - lastChurnHeight
    : 0;
  const elapsedSeconds = lastChurnMs > 0 && effectiveAnchorMs > lastChurnMs
    ? (effectiveAnchorMs - lastChurnMs) / 1000
    : elapsedBlocks * DEFAULT_SECONDS_PER_BLOCK;

  const observedSecPerBlock = resolveObservedBlockTimeSeconds({
    currentHeight,
    anchorTimeMs: effectiveAnchorMs,
    lastChurnHeight,
    lastChurnTimestampMs: lastChurnMs,
    churnTimestampEstimated,
    fallbackSeconds: toFiniteNumber(statusChurn?.secondsPerBlock, 0) || DEFAULT_SECONDS_PER_BLOCK
  });

  const totalCycleBlocks = nextChurnHeight > lastChurnHeight
    ? nextChurnHeight - lastChurnHeight
    : churnInterval;
  const churnEstimate = nextChurnHeight > 0
    ? estimateTargetHeightCountdown({
      targetHeight: nextChurnHeight,
      currentHeight,
      anchorTimeMs: effectiveAnchorMs,
      secondsPerBlock: observedSecPerBlock
    })
    : null;
  const blocksRemaining = churnEstimate ? churnEstimate.blocksRemaining : 0;
  const secondsRemaining = churnEstimate ? churnEstimate.secondsRemaining : 0;
  const percentComplete = totalCycleBlocks > 0
    ? Math.max(0, Math.min(100, Math.round((elapsedBlocks / totalCycleBlocks) * 100)))
    : 0;
  const isOverdue = !isPaused && !vaultsMigrating && nextChurnHeight > 0 && currentHeight >= nextChurnHeight;

  return {
    isPaused,
    pausedBySigningHalt,
    vaultsMigrating,
    isOverdue,
    lastChurnHeight,
    lastChurnMs,
    nextChurnHeight,
    churnIntervalBlocks: churnInterval,
    churnIntervalDays: (churnInterval * DEFAULT_SECONDS_PER_BLOCK) / 86_400,
    elapsedBlocks,
    elapsedSeconds,
    elapsedDays: elapsedSeconds / 86_400,
    blocksRemaining,
    secondsRemaining,
    percentComplete,
    secondsPerBlock: observedSecPerBlock,
    nextChurnEtaMs: !isPaused && churnEstimate && churnEstimate.secondsRemaining > 0
      ? churnEstimate.etaMs
      : null
  };
}

function resolveVaultShort(node) {
  if (typeof node?.current_vault === 'string' && node.current_vault.trim()) {
    return node.current_vault.trim();
  }
  const membership = Array.isArray(node?.signer_membership) ? node.signer_membership : [];
  return membership.length > 0 ? String(membership[membership.length - 1] || '').trim() : '';
}

function isMimirHaltActive(value, currentHeight = 0) {
  const numeric = toFiniteNumber(value, 0);
  if (numeric <= 0) return false;
  if (numeric === 1) return true;
  return currentHeight > 0 ? numeric <= currentHeight : true;
}

function isChainScannerHalted(chain, mimir, currentHeight = 0) {
  if (!chain || !mimir || typeof mimir !== 'object') return false;
  return isMimirHaltActive(mimir[`HALTSCANNER${chain}`], currentHeight)
    || isMimirHaltActive(mimir[`HALT${chain}CHAIN`], currentHeight);
}

function buildChainSyncAndHealth(
  node,
  observedChains,
  maxObservedHeights,
  scannerByNode,
  { maxScannerChainHeights = {}, mimir = null, currentHeight = 0 } = {}
) {
  const isActive = node?.status === 'Active';
  const observeMap = new Map();
  for (const entry of (node?.observe_chains || [])) {
    if (entry?.chain) observeMap.set(String(entry.chain).toUpperCase(), toFiniteNumber(entry.height, 0));
  }
  const scannerMap = scannerByNode.get(node?.node_address) || null;
  const chains = [];
  const laggingChains = [];
  const unhealthyScanners = [];
  const missingPreObsChains = [];
  let healthyScannerCount = 0;

  for (const chain of observedChains) {
    const maxHeight = maxObservedHeights[chain] || 0;
    const hasObservedChain = maxHeight > 0;
    const obsApplicable = isActive && hasObservedChain;
    const preObservation = !hasObservedChain;
    const scannerHalted = isChainScannerHalted(chain, mimir, currentHeight);
    const maxScannerChainHeight = maxScannerChainHeights[chain] || 0;
    const obsHeight = observeMap.has(chain) ? observeMap.get(chain) : null;
    const scan = scannerMap?.[chain] || null;
    const scannerHealthy = scan ? Boolean(scan.healthy) : null;
    const scannerDiff = scan && Number.isFinite(Number(scan.scanner_height_diff))
      ? Number(scan.scanner_height_diff)
      : null;
    const scannerBlockHeight = scan ? toPositiveInt(scan.block_scanner_height, 0) : null;
    const scannerChainHeight = scan ? toPositiveInt(scan.chain_height, 0) : null;

    if (scannerHealthy === true) healthyScannerCount += 1;

    let diff = null;
    let diffLabel = '—';
    let matrixLabel = '—';
    let obsSynced = false;
    let state = 'ok';
    let scannerStatus = null;

    if (obsApplicable) {
      diff = obsHeight !== null && maxHeight > 0 ? obsHeight - maxHeight : null;
      diffLabel = '?';
      if (diff !== null) {
        if (diff >= 0) {
          diffLabel = '✓';
          obsSynced = true;
        } else if (diff < -999) {
          diffLabel = '-1k+';
        } else {
          diffLabel = String(diff);
        }
      }

      if (scannerHealthy === false) {
        state = 'err';
        unhealthyScanners.push({ chain, scannerDiff, reason: 'unhealthy' });
      } else if (diff === null) {
        state = 'unknown';
        laggingChains.push({ chain, diff: null, label: '?' });
      } else if (diff <= -50) {
        state = 'err';
        laggingChains.push({ chain, diff, label: diffLabel });
      } else if (diff < 0) {
        state = 'warn';
        laggingChains.push({ chain, diff, label: diffLabel });
      }
      matrixLabel = scannerHealthy === false ? '!' : diffLabel;
    } else if (preObservation) {
      // Chain is reported by Bifrost scanners (e.g. XMR rollout before first
      // on-chain observe_chains height). Evaluate directly from live Bifrost
      // probes; while halted via HALTSCANNER<CHAIN>/HALT<CHAIN>CHAIN, judge
      // daemon readiness by chain_height vs network tip rather than paused scan diff.
      if (scannerHealthy === true) {
        state = 'ok';
        diffLabel = '✓';
        matrixLabel = '✓';
        scannerStatus = 'ok';
      } else if (scan && scannerHealthy === false && scannerHalted) {
        const daemonDiff = scannerChainHeight > 0 && maxScannerChainHeight > 0
          ? scannerChainHeight - maxScannerChainHeight
          : null;
        diff = daemonDiff;
        if (daemonDiff !== null && daemonDiff >= -5) {
          state = 'ok';
          diffLabel = '✓';
          matrixLabel = '✓';
          scannerStatus = 'paused-synced';
        } else if (daemonDiff !== null && daemonDiff <= -50) {
          state = 'err';
          diffLabel = daemonDiff < -999 ? '-1k+' : String(daemonDiff);
          matrixLabel = diffLabel;
          scannerStatus = 'paused-syncing';
        } else if (daemonDiff !== null) {
          state = 'warn';
          diffLabel = String(daemonDiff);
          matrixLabel = diffLabel;
          scannerStatus = 'paused-syncing';
        } else {
          state = 'warn';
          diffLabel = 'PAU';
          matrixLabel = '!';
          scannerStatus = 'paused-syncing';
        }
      } else if (scan && scannerHealthy === false) {
        state = 'err';
        diffLabel = '!BFR';
        matrixLabel = '!';
        scannerStatus = 'err';
        unhealthyScanners.push({ chain, scannerDiff, reason: 'unhealthy' });
      } else if (scannerMap) {
        state = 'warn';
        diffLabel = '×';
        matrixLabel = '×';
        scannerStatus = 'missing';
        missingPreObsChains.push(chain);
      } else {
        state = 'unknown';
        diffLabel = '—';
        matrixLabel = '—';
        scannerStatus = 'no-probe';
      }
    } else {
      // Non-Active nodes (Standby/Ready/Whitelisted/Disabled) cannot submit
      // on-chain observe_chains updates; historical heights stay frozen at
      // their last active churn. Evaluate health strictly from live Bifrost
      // scanner probes when available.
      if (scannerHealthy === false) {
        state = 'err';
        diffLabel = '!BFR';
        matrixLabel = '!';
        unhealthyScanners.push({ chain, scannerDiff, reason: 'unhealthy' });
      } else if (scannerHealthy === true) {
        state = 'ok';
        diffLabel = '✓';
        matrixLabel = '✓';
      } else {
        state = 'unknown';
        diffLabel = '—';
        matrixLabel = '—';
      }
    }

    chains.push({
      chain,
      obsApplicable,
      preObservation,
      scannerHalted,
      scannerStatus,
      observedHeight: obsHeight,
      maxHeight,
      diff,
      diffLabel,
      matrixLabel,
      obsSynced,
      scannerHealthy,
      scannerDiff,
      scannerBlockHeight,
      scannerChainHeight,
      state
    });
  }

  const allChainsSynced = isActive
    ? (laggingChains.length === 0 && observedChains.length > 0)
    : (healthyScannerCount > 0 && unhealthyScanners.length === 0);
  const allScannersHealthy = unhealthyScanners.length === 0;
  const healthState = !isActive
    ? (unhealthyScanners.length > 0 ? 'err' : (healthyScannerCount > 0 ? 'ok' : 'unknown'))
    : (unhealthyScanners.length > 0 || laggingChains.some((c) => c.diff !== null && c.diff <= -50)
      ? 'err'
      : (laggingChains.length > 0 ? 'lag' : 'ok'));

  return {
    chains,
    laggingChains,
    unhealthyScanners,
    missingPreObsChains,
    healthyScannerCount,
    allChainsSynced,
    allScannersHealthy,
    hasScannerData: Boolean(scannerMap),
    healthState
  };
}

/**
 * Compute total exogenous (non-RUNE) L1 assets held in Active & Retiring Asgard
 * vaults valued at pool TOR prices, plus the pooled / trade / secured breakdown
 * matching Vault Explorer's asset normalization.
 */
export function computeExogenousVaultSummary(vaultSnapshot = null, poolsFallback = []) {
  const rawVaults = Array.isArray(vaultSnapshot?.vaults) ? vaultSnapshot.vaults : [];
  if (rawVaults.length === 0) return null;

  const heldVaults = rawVaults.filter((v) => v?.status === 'ActiveVault' || v?.status === 'RetiringVault');
  if (heldVaults.length === 0) return null;

  const pools = Array.isArray(vaultSnapshot?.pools) && vaultSnapshot.pools.length > 0
    ? vaultSnapshot.pools
    : (Array.isArray(poolsFallback) ? poolsFallback : []);

  const prices = {};
  const normToPool = {};
  let pooledExogenousUsd = 0;
  for (const pool of pools) {
    const asset = String(pool?.asset || '').trim();
    const price = e8ToRune(pool?.asset_tor_price);
    if (!asset || price <= 0) continue;
    prices[asset] = price;
    normToPool[normalizeAsset(asset)] = asset;
    const balAsset = e8ToRune(pool?.balance_asset);
    if (balAsset > 0) pooledExogenousUsd += balAsset * price;
  }

  let totalExogenousVaultUsd = 0;
  for (const vault of heldVaults) {
    for (const coin of (vault?.coins || [])) {
      const asset = String(coin?.asset || '').trim();
      if (!asset || asset === 'THOR.RUNE') continue;
      const price = prices[asset];
      if (!price || price <= 0) continue;
      totalExogenousVaultUsd += e8ToRune(coin?.amount) * price;
    }
  }
  if (totalExogenousVaultUsd <= 0) return null;

  let tradeAssetsUsd = 0;
  for (const tu of (Array.isArray(vaultSnapshot?.tradeUnits) ? vaultSnapshot.tradeUnits : [])) {
    const poolAsset = normToPool[normalizeAsset(tu?.asset)];
    if (!poolAsset || !prices[poolAsset]) continue;
    tradeAssetsUsd += e8ToRune(tu?.depth) * prices[poolAsset];
  }

  let securedAssetsUsd = 0;
  for (const sa of (Array.isArray(vaultSnapshot?.securedAssets) ? vaultSnapshot.securedAssets : [])) {
    const poolAsset = normToPool[normalizeAsset(sa?.asset)];
    if (!poolAsset || !prices[poolAsset]) continue;
    securedAssetsUsd += e8ToRune(sa?.depth) * prices[poolAsset];
  }

  const otherVaultUsd = Math.max(0, totalExogenousVaultUsd - pooledExogenousUsd - tradeAssetsUsd - securedAssetsUsd);

  return {
    activeVaultCount: heldVaults.filter((v) => v.status === 'ActiveVault').length,
    retiringVaultCount: heldVaults.filter((v) => v.status === 'RetiringVault').length,
    totalExogenousVaultUsd,
    pooledExogenousUsd,
    tradeAssetsUsd,
    securedAssetsUsd,
    otherVaultUsd
  };
}

/**
 * Normalize approved upcoming THORChain upgrade proposals (e.g., v3.22.0 @ #29,048,000)
 * sorted soonest-first with block/time estimates anchored to the latest chain height.
 */
export function normalizeScheduledUpgrades(rawProposals = null, {
  currentHeight = 0,
  secondsPerBlock = DEFAULT_SECONDS_PER_BLOCK,
  nowMs = Date.now(),
  anchorTimeMs = null
} = {}) {
  const list = Array.isArray(rawProposals)
    ? rawProposals
    : (Array.isArray(rawProposals?.upgrade_proposals) ? rawProposals.upgrade_proposals : []);
  if (list.length === 0 || currentHeight <= 0) return [];

  const effectiveAnchorMs = toFiniteNumber(anchorTimeMs, 0) || nowMs;

  return list
    .filter((p) => p?.approved === true && toPositiveInt(p?.height, 0) > currentHeight)
    .map((p) => {
      const name = String(p.name || '').trim();
      const targetHeight = toPositiveInt(p.height, 0);
      const estimate = estimateTargetHeightCountdown({
        targetHeight,
        currentHeight,
        anchorTimeMs: effectiveAnchorMs,
        secondsPerBlock
      });
      const approvers = Array.isArray(p.approvers) ? p.approvers : [];
      const approvedPercent = toFiniteNumber(p.approved_percent, 0);
      return {
        name,
        displayVersion: name ? (/^v/i.test(name) ? name : `v${name}`) : 'Upgrade',
        height: targetHeight,
        blocksRemaining: estimate.blocksRemaining,
        secondsRemaining: estimate.secondsRemaining,
        secondsPerBlock: estimate.secondsPerBlock,
        etaMs: estimate.etaMs,
        approvedPercent,
        approverCount: approvers.length,
        info: String(p.info || '').trim()
      };
    })
    .sort((a, b) => a.height - b.height);
}

/**
 * Main pure normalization entry point for the Nodes dashboard.
 */
export function normalizeNodesDashboard({
  snapshot = null,
  statusLive = null,
  vaultSnapshot = null,
  ipInfo = {},
  liveHead = null,
  bondPrograms = null,
  nowMs = Date.now()
} = {}) {
  // Ignore empty Unknown placeholder rows from THORNode (no node_address).
  const rawNodes = (Array.isArray(snapshot?.nodes) ? snapshot.nodes : [])
    .filter((n) => String(n?.node_address || '').trim().length > 0);
  const governance = resolveGovernanceParams(snapshot?.mimir, snapshot?.constants);
  const { currentHeight, anchorTimeMs } = resolveCurrentHead(snapshot, statusLive, liveHead, nowMs);
  const runePriceUsd = e8ToRune(snapshot?.network?.rune_price_in_tor);
  const churn = resolveChurnSummary({ snapshot, statusLive, currentHeight, anchorTimeMs, governance, nowMs });

  // Index Vanaheimex Bifrost scanner health by node address
  const scannerByNode = new Map();
  if (Array.isArray(snapshot?.bifrost_scanners)) {
    for (const entry of snapshot.bifrost_scanners) {
      if (entry?.node_address && entry?.scanner && typeof entry.scanner === 'object') {
        scannerByNode.set(entry.node_address, entry.scanner);
      }
    }
  }

  // Index RUNEBond marketplace listings (snapshot first, then optional dev fallback)
  const runebondByNode = new Map();
  const rawRunebond = Array.isArray(snapshot?.runebond_nodes) && snapshot.runebond_nodes.length > 0
    ? snapshot.runebond_nodes
    : (Array.isArray(bondPrograms?.runebond_nodes) ? bondPrograms.runebond_nodes : []);
  for (const entry of rawRunebond) {
    const addr = String(entry?.node_address || '').trim();
    if (!addr) continue;
    runebondByNode.set(addr, entry);
  }

  // Index Rujira bRUNE liquid-bond contract allocations (snapshot first, then optional dev fallback)
  const bruneSource = (snapshot?.brune_nodes && Array.isArray(snapshot.brune_nodes.nodes))
    ? snapshot.brune_nodes
    : ((bondPrograms?.brune_nodes && Array.isArray(bondPrograms.brune_nodes.nodes)) ? bondPrograms.brune_nodes : null);
  const bruneByNode = new Map();
  if (bruneSource?.nodes) {
    for (const entry of bruneSource.nodes) {
      const addr = String(entry?.addr || entry?.node_address || '').trim();
      if (!addr) continue;
      bruneByNode.set(addr, entry);
    }
  }

  // Max observed chain heights across Active nodes (fall back to all nodes),
  // plus any external chains reported by live Bifrost scanners (e.g. XMR pre-launch).
  const rawActiveNodes = rawNodes.filter((n) => n?.status === 'Active');
  const heightBasisNodes = rawActiveNodes.length > 0 ? rawActiveNodes : rawNodes;
  const maxObservedHeights = {};
  const maxScannerChainHeights = {};
  const chainSet = new Set();
  for (const node of heightBasisNodes) {
    for (const entry of (node?.observe_chains || [])) {
      const chain = String(entry?.chain || '').toUpperCase();
      const h = toPositiveInt(entry?.height, 0);
      if (!chain) continue;
      chainSet.add(chain);
      if (h > (maxObservedHeights[chain] || 0)) {
        maxObservedHeights[chain] = h;
      }
    }
    const scannerMap = scannerByNode.get(node?.node_address);
    if (scannerMap) {
      for (const [rawChain, scan] of Object.entries(scannerMap)) {
        const chain = String(rawChain || '').toUpperCase();
        if (!chain || chain === 'THOR') continue;
        chainSet.add(chain);
        const ch = toPositiveInt(scan?.chain_height, 0);
        if (ch > (maxScannerChainHeights[chain] || 0)) {
          maxScannerChainHeights[chain] = ch;
        }
      }
    }
  }
  const observedChains = [...chainSet].sort();

  // Determine latest active validator version
  let latestVersion = String(snapshot?.version?.next || snapshot?.version?.current || '').trim();
  for (const node of rawActiveNodes) {
    const ver = String(node?.version || '').trim();
    if (ver && compareSemver(ver, latestVersion) > 0) {
      latestVersion = ver;
    }
  }

  // Effective bond cap across active nodes
  const activeBondMetrics = resolveEffectiveBondCap(rawActiveNodes.map((n) => e8ToRune(n.total_bond)));

  const standbyCandidates = rawNodes
    .filter((n) => n?.status === 'Standby' || n?.status === 'Ready')
    .map((n) => ({
      node: n,
      bondE8: toFiniteNumber(n.total_bond, 0),
      isEligible: Number(n?.preflight_status?.code) === 0
        && toFiniteNumber(n.total_bond, 0) >= governance.minimumBondE8
        && !(toPositiveInt(n?.jail?.release_height, 0) > currentHeight)
    }));

  const eligibleSorted = standbyCandidates
    .filter((c) => c.isEligible)
    .sort((a, b) => b.bondE8 - a.bondE8);

  const churnPlan = computeChurnForecast({
    rawActiveNodes,
    eligibleSorted,
    governance,
    currentHeight,
    lastChurnHeight: churn.lastChurnHeight,
    version: snapshot?.version
  });
  const {
    flagsByAddress,
    badMetaByAddress,
    leavingAddressSet,
    enteringRankMap,
    availableSpots,
    maxRemove,
    lowBondChurnActive
  } = churnPlan;

  // Distinct vaults for deterministic color index
  const vaultColorMap = new Map();
  let nextVaultIdx = 0;

  // Build normalized rows
  const nodes = rawNodes.map((raw) => {
    const address = String(raw?.node_address || '').trim();
    const operatorAddress = String(raw?.node_operator_address || '').trim();
    const status = String(raw?.status || 'Unknown');
    const isActive = status === 'Active';
    const isStandby = status === 'Standby' || status === 'Ready';
    const isWhitelisted = status === 'Whitelisted';
    const isDisabled = status === 'Disabled' || status === 'Unknown';

    const totalBondE8 = toFiniteNumber(raw?.total_bond, 0);
    const totalBondRune = totalBondE8 / 1e8;
    const totalBondUsd = totalBondRune * runePriceUsd;
    const isOverEffectiveCap = isActive
      && activeBondMetrics.maxEffectiveBondRune > 0
      && totalBondRune > activeBondMetrics.maxEffectiveBondRune;
    const effectiveBondRune = isActive && activeBondMetrics.maxEffectiveBondRune > 0
      ? Math.min(totalBondRune, activeBondMetrics.maxEffectiveBondRune)
      : totalBondRune;

    const currentAwardRune = e8ToRune(raw?.current_award);
    const currentAwardUsd = currentAwardRune * runePriceUsd;

    // Annualized APR & daily-compounded APY based on observed cycle elapsed time
    let apr = null;
    let apy = null;
    let monthlyReturnRune = null;
    let annualReturnRune = null;
    if (isActive && totalBondRune > 0 && churn.elapsedSeconds > 60) {
      const ratePerYear = (currentAwardRune / totalBondRune) * (SECONDS_PER_YEAR / churn.elapsedSeconds);
      if (Number.isFinite(ratePerYear) && ratePerYear >= 0) {
        apr = ratePerYear * 100;
        apy = (Math.pow(1 + ratePerYear / 365, 365) - 1) * 100;
        annualReturnRune = totalBondRune * ratePerYear;
        monthlyReturnRune = annualReturnRune / 12;
      }
    }

    const operatorFeeBps = toFiniteNumber(raw?.bond_providers?.node_operator_fee, 0);
    const operatorFeePct = operatorFeeBps / 100;
    const rawProviders = Array.isArray(raw?.bond_providers?.providers)
      ? raw.bond_providers.providers
      : [];
    const providers = rawProviders
      .map((p) => {
        const bondRune = e8ToRune(p?.bond);
        const provAddr = String(p?.bond_address || '').trim();
        return {
          address: provAddr,
          shortAddr: shortAddress(provAddr, 4),
          bondRune,
          bondUsd: bondRune * runePriceUsd,
          sharePct: totalBondRune > 0 ? (bondRune / totalBondRune) * 100 : 0,
          isOperator: provAddr === operatorAddress,
          isBruneContract: provAddr === BRUNE_CONTRACT_ADDRESS
        };
      })
      .sort((a, b) => b.bondRune - a.bondRune);

    const activeBlockHeight = toPositiveInt(raw?.active_block_height, 0);
    const statusSince = toPositiveInt(raw?.status_since, 0);
    const ageBlocks = isActive && activeBlockHeight > 0 && currentHeight >= activeBlockHeight
      ? currentHeight - activeBlockHeight
      : (statusSince > 0 && currentHeight >= statusSince ? currentHeight - statusSince : 0);
    const ageDays = (ageBlocks * churn.secondsPerBlock) / 86_400;

    const jailReleaseHeight = toPositiveInt(raw?.jail?.release_height, 0);
    const jailReason = String(raw?.jail?.reason || '').trim();
    const isJailed = jailReleaseHeight > 0 && currentHeight > 0 && jailReleaseHeight > currentHeight;
    const jailBlocksLeft = isJailed ? jailReleaseHeight - currentHeight : 0;
    const jailSecondsLeft = isJailed ? jailBlocksLeft * churn.secondsPerBlock : 0;
    const lastJailAgoBlocks = !isJailed && jailReleaseHeight > 0 && currentHeight >= jailReleaseHeight
      ? currentHeight - jailReleaseHeight
      : null;

    const preflightCode = raw?.preflight_status?.code !== undefined
      ? Number(raw.preflight_status.code)
      : null;
    const preflightStatus = String(raw?.preflight_status?.status || '').trim();
    const preflightReason = String(raw?.preflight_status?.reason || '').trim();
    const isPreflightReady = preflightCode === 0;

    const isEligible = isStandby
      && isPreflightReady
      && totalBondE8 >= governance.minimumBondE8
      && !isJailed;
    const joinRank = enteringRankMap.get(address) || null;
    const isLikelyToJoin = joinRank !== null;

    const ipAddress = String(raw?.ip_address || '').trim();
    const geo = (ipAddress && ipInfo?.[ipAddress]) || null;
    const isp = String(geo?.isp || '').trim();
    const ispGroup = normalizeIspGroup(isp);
    const ispLogoPath = isp ? getIspLogoPath(isp) : null;
    const countryCode = String(geo?.countryCode || '').trim().toUpperCase();
    const countryFlag = resolveCountryFlag(countryCode);

    const version = String(raw?.version || '').trim();
    const isLatestVersion = Boolean(version && latestVersion && compareSemver(version, latestVersion) >= 0);

    const currentVault = resolveVaultShort(raw);
    let vaultColorIndex = null;
    if (currentVault) {
      if (!vaultColorMap.has(currentVault)) {
        vaultColorMap.set(currentVault, nextVaultIdx % 8);
        nextVaultIdx += 1;
      }
      vaultColorIndex = vaultColorMap.get(currentVault);
    }

    const chainHealth = buildChainSyncAndHealth(raw, observedChains, maxObservedHeights, scannerByNode, {
      maxScannerChainHeights,
      mimir: snapshot?.mimir,
      currentHeight
    });

    // RUNEBond marketplace metadata
    const rbRaw = runebondByNode.get(address) || null;
    const runebond = rbRaw
      ? {
        available: true,
        name: String(rbRaw.name || '').trim(),
        minRune: toFiniteNumber(rbRaw.min_rune ?? rbRaw.minRune, 0) / 1e8,
        capacityRune: toFiniteNumber(rbRaw.max_rune ?? rbRaw.maxRune, 0) / 1e8,
        description: String(rbRaw.description || '').trim(),
        url: `https://app.runebond.com/nodes/${address}`
      }
      : null;

    // Rujira bRUNE liquid-bond contract allocation (contract state first, bond_providers fallback)
    const brRaw = bruneByNode.get(address) || null;
    const bruneProvider = providers.find((p) => p.isBruneContract) || null;
    let brune = null;
    if (brRaw) {
      const bondedRune = e8ToRune(brRaw.bond);
      const capacityRune = e8ToRune(brRaw.capacity);
      brune = {
        isListed: true,
        bondedRune,
        capacityRune,
        acceptingBond: capacityRune > 0,
        isLeaving: Boolean(brRaw.is_leaving),
        status: String(brRaw.status || '').trim(),
        fromContract: true
      };
    } else if (bruneProvider) {
      brune = {
        isListed: true,
        bondedRune: bruneProvider.bondRune,
        capacityRune: null,
        acceptingBond: null,
        isLeaving: false,
        status: status.toLowerCase(),
        fromContract: false
      };
    }

    // Enrich churn-out flags with structured hover diagnostics (especially BAD)
    const baseFlags = isActive && leavingAddressSet.has(address)
      ? (flagsByAddress.get(address) || [])
      : [];
    const badMeta = badMetaByAddress.get(address) || null;
    const missingBlocks = toFiniteNumber(raw?.missing_blocks, 0);
    const enrichedChurnOutFlags = baseFlags.map((flag) => {
      const details = [];
      if (flag.code === 'BAD' && badMeta) {
        const multText = badMeta.slashMultiplier !== null
          ? ` (${badMeta.slashMultiplier.toFixed(1)}× active avg ${badMeta.avgSlashPoints.toLocaleString('en-US')})`
          : '';
        details.push(`Slash points: ${badMeta.slashPoints.toLocaleString('en-US')} — #${badMeta.slashRank}/${badMeta.activeCount}${multText}`);
        details.push(badMeta.crossedRedline
          ? `Crossed redline threshold (score ${Number(badMeta.score).toLocaleString('en-US')} ≤ ${Number(badMeta.redline).toLocaleString('en-US')}, 1/${badMeta.redlineDivisor} avg)`
          : `Lowest slash score in active set (no node crossed 1/${badMeta.redlineDivisor} redline)`);
        if (isJailed) {
          details.push(`Currently jailed: ${jailReason || 'no reason'} (${jailBlocksLeft.toLocaleString('en-US')} blks left)`);
        } else if (jailReason && lastJailAgoBlocks !== null) {
          details.push(`Recent jail: ${jailReason} (${lastJailAgoBlocks.toLocaleString('en-US')} blks ago)`);
        }
        if (missingBlocks > 0) {
          details.push(`Missing blocks: ${missingBlocks.toLocaleString('en-US')}`);
        }
        if (chainHealth.unhealthyScanners.length > 0) {
          details.push(`Unhealthy Bifrost: ${chainHealth.unhealthyScanners.map((s) => s.chain).join(', ')}`);
        }
        if (chainHealth.laggingChains.length > 0) {
          details.push(`Lagging chains: ${chainHealth.laggingChains.slice(0, 4).map((c) => `${c.chain} ${c.label}`).join(', ')}`);
        }
      } else if (flag.code === 'OLD') {
        details.push(`Active since block #${(statusSince || activeBlockHeight).toLocaleString('en-US')} (${Math.round(ageDays)}d)`);
        details.push('Longest-serving active validator selected for rotation');
      } else if (flag.code === 'VER') {
        details.push(`Running v${version || '?'} below minimum join version v${latestVersion || '?'}`);
        details.push('Past ChurnOutForLowVersionBlocks grace period');
      } else if (flag.code === 'LOW') {
        details.push(`Lowest bond in active set at capacity (${rawActiveNodes.length}/${governance.desiredValidatorSet})`);
      } else if (flag.code === 'LEAVE') {
        details.push('Operator submitted a voluntary LEAVE transaction');
      } else if (flag.code === 'FORCED') {
        details.push('Validator was banned by node vote (forced_to_leave)');
      } else if (flag.code === 'MISS') {
        details.push(`Missed ${missingBlocks.toLocaleString('en-US')} blocks (exceeds MissingBlockChurnOut=${governance.missingBlockChurnOut})`);
      }
      return { ...flag, details };
    });

    return {
      nodeAddress: address,
      shortAddr: shortAddress(address, 4),
      operatorAddress,
      operatorShort: shortAddress(operatorAddress, 4),
      operatorCensorFlag: getOperatorCensorFlag(operatorAddress),
      status,
      isActive,
      isStandby,
      isEligible,
      isWhitelisted,
      isDisabled,
      isLikelyToJoin,
      joinRank,
      churnOutFlags: enrichedChurnOutFlags,
      isChurningOut: enrichedChurnOutFlags.length > 0,
      badMeta,
      requestedToLeave: Boolean(raw?.requested_to_leave),
      forcedToLeave: Boolean(raw?.forced_to_leave),
      maintenance: Boolean(raw?.maintenance),
      missingBlocks,
      totalBondE8,
      totalBondRune,
      totalBondUsd,
      effectiveBondRune,
      isOverEffectiveCap,
      currentAwardRune,
      currentAwardUsd,
      apr,
      apy,
      monthlyReturnRune,
      monthlyReturnUsd: monthlyReturnRune !== null ? monthlyReturnRune * runePriceUsd : null,
      annualReturnRune,
      annualReturnUsd: annualReturnRune !== null ? annualReturnRune * runePriceUsd : null,
      slashPoints: toFiniteNumber(raw?.slash_points, 0),
      operatorFeeBps,
      operatorFeePct,
      providerCount: providers.length,
      providers,
      activeBlockHeight,
      statusSince,
      ageBlocks,
      ageDays,
      isJailed,
      jailReleaseHeight,
      jailBlocksLeft,
      jailSecondsLeft,
      lastJailAgoBlocks,
      jailReason,
      preflightCode,
      preflightStatus,
      preflightReason,
      isPreflightReady,
      version,
      isLatestVersion,
      ipAddress,
      isp,
      ispGroup,
      ispLogoPath,
      countryCode,
      countryFlag,
      currentVault,
      vaultShort: currentVault ? shortAddress(currentVault, 4) : '',
      vaultColorIndex,
      vaultCount: toFiniteNumber(raw?.vault_count, Array.isArray(raw?.signer_membership) ? raw.signer_membership.length : 0),
      pubKeySecp256k1: String(raw?.pub_key_set?.secp256k1 || '').trim(),
      peerId: String(raw?.peer_id || '').trim(),
      runebond,
      brune,
      ...chainHealth
    };
  });

  // Aggregate macro stats
  const activeNodes = nodes.filter((n) => n.isActive);
  const standbyNodes = nodes.filter((n) => n.isStandby);
  const eligibleNodes = nodes.filter((n) => n.isEligible);
  const whitelistedNodes = nodes.filter((n) => n.isWhitelisted);
  const disabledNodes = nodes.filter((n) => n.isDisabled);

  const totalActiveBondRune = activeNodes.reduce((sum, n) => sum + n.totalBondRune, 0);
  const totalStandbyBondRune = standbyNodes.reduce((sum, n) => sum + n.totalBondRune, 0);
  const totalEligibleBondRune = eligibleNodes.reduce((sum, n) => sum + n.totalBondRune, 0);
  const totalCurrentAwardsRune = activeNodes.reduce((sum, n) => sum + n.currentAwardRune, 0);

  const averageApr = activeNodes.length > 0 && churn.elapsedSeconds > 60 && totalActiveBondRune > 0
    ? (totalCurrentAwardsRune / totalActiveBondRune) * (SECONDS_PER_YEAR / churn.elapsedSeconds) * 100
    : null;
  const averageApy = averageApr !== null
    ? (Math.pow(1 + (averageApr / 100) / 365, 365) - 1) * 100
    : null;
  const avgNodeMonthlyRune = averageApr !== null
    ? (activeBondMetrics.averageBondRune * (averageApr / 100)) / 12
    : null;
  const avgNodeAnnualRune = averageApr !== null
    ? activeBondMetrics.averageBondRune * (averageApr / 100)
    : null;

  const leavingNodes = activeNodes
    .filter((n) => n.isChurningOut)
    .sort((a, b) => b.totalBondRune - a.totalBondRune);
  const enteringNodes = eligibleNodes
    .filter((n) => n.isLikelyToJoin)
    .sort((a, b) => (a.joinRank || 99) - (b.joinRank || 99));
  const leavingBondRune = leavingNodes.reduce((sum, n) => sum + n.totalBondRune, 0);
  const enteringBondRune = enteringNodes.reduce((sum, n) => sum + n.totalBondRune, 0);
  const netBondDeltaRune = enteringBondRune - leavingBondRune;

  const highestStandbyBondRune = standbyNodes.reduce((max, n) => Math.max(max, n.totalBondRune), 0);
  const lowestEligibleBondRune = eligibleNodes.length > 0
    ? eligibleNodes.reduce((min, n) => Math.min(min, n.totalBondRune), Infinity)
    : 0;
  const leastToChurnInRune = enteringNodes.length > 0
    ? enteringNodes[enteringNodes.length - 1].totalBondRune
    : governance.minimumBondRune;

  // Version breakdown among active nodes
  const versionCounts = new Map();
  for (const n of activeNodes) {
    const v = n.version || 'unknown';
    versionCounts.set(v, (versionCounts.get(v) || 0) + 1);
  }
  const versionBreakdown = [...versionCounts.entries()]
    .map(([ver, count]) => ({
      version: ver,
      count,
      sharePct: activeNodes.length > 0 ? (count / activeNodes.length) * 100 : 0,
      isLatest: Boolean(latestVersion && compareSemver(ver, latestVersion) >= 0)
    }))
    .sort((a, b) => compareSemver(b.version, a.version));
  const latestVersionCount = versionBreakdown
    .filter((v) => v.isLatest)
    .reduce((sum, v) => sum + v.count, 0);
  const latestVersionSharePct = activeNodes.length > 0
    ? (latestVersionCount / activeNodes.length) * 100
    : 0;

  // ISP concentration among active nodes
  const ispCounts = new Map();
  for (const n of activeNodes) {
    const key = n.ispGroup || 'Unknown';
    const cur = ispCounts.get(key) || { group: key, count: 0, bondRune: 0, logoPath: n.ispLogoPath };
    cur.count += 1;
    cur.bondRune += n.totalBondRune;
    if (!cur.logoPath && n.ispLogoPath) cur.logoPath = n.ispLogoPath;
    ispCounts.set(key, cur);
  }
  const ispBreakdown = [...ispCounts.values()]
    .map((entry) => ({
      ...entry,
      sharePct: activeNodes.length > 0 ? (entry.count / activeNodes.length) * 100 : 0,
      bondSharePct: totalActiveBondRune > 0 ? (entry.bondRune / totalActiveBondRune) * 100 : 0
    }))
    .sort((a, b) => b.count - a.count || b.bondRune - a.bondRune);

  // Country distribution among active nodes
  const countryCounts = new Map();
  for (const n of activeNodes) {
    const code = n.countryCode || 'UNK';
    const cur = countryCounts.get(code) || { code, flag: resolveCountryFlag(code), count: 0 };
    cur.count += 1;
    countryCounts.set(code, cur);
  }
  const countryBreakdown = [...countryCounts.values()]
    .map((entry) => ({
      ...entry,
      sharePct: activeNodes.length > 0 ? (entry.count / activeNodes.length) * 100 : 0
    }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));

  const syncedActiveCount = activeNodes.filter((n) => n.healthState === 'ok').length;
  const laggingActiveCount = activeNodes.filter((n) => n.healthState !== 'ok').length;
  const jailedActiveCount = activeNodes.filter((n) => n.isJailed).length;
  const outdatedActiveCount = activeNodes.filter((n) => !n.isLatestVersion).length;

  const totalPooledRune = e8ToRune(snapshot?.network?.available_pools_rune)
    || (Array.isArray(snapshot?.pools)
      ? snapshot.pools
        .filter((p) => p?.status === 'Available')
        .reduce((sum, p) => sum + e8ToRune(p.balance_rune), 0)
      : 0);

  const effectiveSecurityBondRune = e8ToRune(snapshot?.network?.effective_security_bond)
    || activeBondMetrics.effectiveSecurityBondRune;
  const totalActiveBondUsd = totalActiveBondRune * runePriceUsd;
  const effectiveSecurityBondUsd = effectiveSecurityBondRune * runePriceUsd;
  const vaultSummary = computeExogenousVaultSummary(vaultSnapshot, snapshot?.pools);
  const exogenousVaultUsd = vaultSummary?.totalExogenousVaultUsd ?? null;
  const bondToVaultRatio = exogenousVaultUsd && exogenousVaultUsd > 0 && totalActiveBondUsd > 0
    ? totalActiveBondUsd / exogenousVaultUsd
    : null;
  const effectiveBondToVaultRatio = exogenousVaultUsd && exogenousVaultUsd > 0 && effectiveSecurityBondUsd > 0
    ? effectiveSecurityBondUsd / exogenousVaultUsd
    : null;

  const rawUpgradeProposals = Array.isArray(snapshot?.upgrade_proposals) && snapshot.upgrade_proposals.length > 0
    ? snapshot.upgrade_proposals
    : (Array.isArray(bondPrograms?.upgrade_proposals) ? bondPrograms.upgrade_proposals : []);
  const scheduledUpgrades = normalizeScheduledUpgrades(rawUpgradeProposals, {
    currentHeight,
    secondsPerBlock: churn.secondsPerBlock,
    anchorTimeMs,
    nowMs
  });

  const chainReadiness = {};
  for (const chain of observedChains) {
    const preObservation = !(maxObservedHeights[chain] > 0);
    const scannerHalted = isChainScannerHalted(chain, snapshot?.mimir, currentHeight);
    let activeSynced = 0;
    let activeMissing = 0;
    let activeNoProbe = 0;
    for (const n of activeNodes) {
      const ch = n.chains.find((c) => c.chain === chain);
      if (!ch) continue;
      if (ch.state === 'ok') activeSynced += 1;
      else if (ch.scannerStatus === 'missing') activeMissing += 1;
      else if (ch.scannerStatus === 'no-probe') activeNoProbe += 1;
    }
    chainReadiness[chain] = {
      preObservation,
      scannerHalted,
      maxScannerChainHeight: maxScannerChainHeights[chain] || 0,
      activeSynced,
      activeMissing,
      activeNoProbe,
      activeTotal: activeNodes.length
    };
  }

  return {
    currentHeight,
    runePriceUsd,
    latestVersion,
    scheduledUpgrades,
    nextUpgrade: scheduledUpgrades[0] || null,
    observedChains,
    maxObservedHeights,
    maxScannerChainHeights,
    chainReadiness,
    governance,
    churn,
    nodes,
    counts: {
      active: activeNodes.length,
      eligible: eligibleNodes.length,
      standby: standbyNodes.length,
      whitelisted: whitelistedNodes.length,
      disabled: disabledNodes.length,
      all: nodes.length
    },
    activeStats: {
      count: activeNodes.length,
      desired: governance.desiredValidatorSet,
      totalBondRune: totalActiveBondRune,
      totalBondUsd: totalActiveBondUsd,
      averageBondRune: activeBondMetrics.averageBondRune,
      averageBondUsd: activeBondMetrics.averageBondRune * runePriceUsd,
      medianBondRune: activeBondMetrics.medianBondRune,
      minBondRune: activeBondMetrics.minBondRune,
      minBondUsd: activeBondMetrics.minBondRune * runePriceUsd,
      maxBondRune: activeBondMetrics.maxBondRune,
      maxEffectiveBondRune: activeBondMetrics.maxEffectiveBondRune,
      maxEffectiveBondUsd: activeBondMetrics.maxEffectiveBondRune * runePriceUsd,
      effectiveSecurityBondRune,
      effectiveSecurityBondUsd,
      totalPooledRune,
      bondToPoolRatio: totalPooledRune > 0 ? totalActiveBondRune / totalPooledRune : null,
      exogenousVaultUsd,
      bondToVaultRatio,
      effectiveBondToVaultRatio,
      vaultSummary,
      totalCurrentAwardsRune,
      totalCurrentAwardsUsd: totalCurrentAwardsRune * runePriceUsd,
      averageApr,
      averageApy,
      avgNodeMonthlyRune,
      avgNodeMonthlyUsd: avgNodeMonthlyRune !== null ? avgNodeMonthlyRune * runePriceUsd : null,
      avgNodeAnnualRune,
      avgNodeAnnualUsd: avgNodeAnnualRune !== null ? avgNodeAnnualRune * runePriceUsd : null,
      syncedCount: syncedActiveCount,
      laggingCount: laggingActiveCount,
      jailedCount: jailedActiveCount,
      outdatedCount: outdatedActiveCount,
      latestVersionCount,
      latestVersionSharePct
    },
    standbyStats: {
      count: standbyNodes.length,
      eligibleCount: eligibleNodes.length,
      totalBondRune: totalStandbyBondRune,
      totalBondUsd: totalStandbyBondRune * runePriceUsd,
      eligibleBondRune: totalEligibleBondRune,
      eligibleBondUsd: totalEligibleBondRune * runePriceUsd,
      highestBondRune: highestStandbyBondRune,
      lowestEligibleBondRune,
      leastToChurnInRune
    },
    churnForecast: {
      availableSpots,
      maxRemove,
      lowBondChurnActive,
      leavingCount: leavingNodes.length,
      leavingBondRune,
      leavingBondUsd: leavingBondRune * runePriceUsd,
      leavingNodes: leavingNodes.map((n) => ({
        nodeAddress: n.nodeAddress,
        shortAddr: n.shortAddr,
        totalBondRune: n.totalBondRune,
        flags: n.churnOutFlags.map((f) => f.code),
        flagDetails: n.churnOutFlags
      })),
      enteringCount: enteringNodes.length,
      enteringBondRune,
      enteringBondUsd: enteringBondRune * runePriceUsd,
      enteringNodes: enteringNodes.map((n) => ({
        nodeAddress: n.nodeAddress,
        shortAddr: n.shortAddr,
        totalBondRune: n.totalBondRune,
        rank: n.joinRank
      })),
      netBondDeltaRune,
      netBondDeltaUsd: netBondDeltaRune * runePriceUsd
    },
    versionBreakdown,
    ispBreakdown,
    countryBreakdown,
    bondProgramStats: {
      runebondCount: nodes.filter((n) => n.runebond?.available).length,
      runebondActiveCount: activeNodes.filter((n) => n.runebond?.available).length,
      bruneCount: nodes.filter((n) => n.brune?.isListed).length,
      bruneActiveCount: activeNodes.filter((n) => n.brune?.isListed).length,
      bruneAcceptingCount: nodes.filter((n) => n.brune?.acceptingBond === true).length,
      bruneTotalBondedRune: bruneSource ? e8ToRune(bruneSource.bond) : null,
      bruneTotalCapacityRune: bruneSource ? e8ToRune(bruneSource.capacity) : null
    },
    freshness: {
      nodesFetchedAt: snapshot?.field_meta?.nodes?.fetched_at || snapshot?.as_of || null,
      scannersFetchedAt: snapshot?.field_meta?.bifrost_scanners?.fetched_at || null,
      networkFetchedAt: snapshot?.field_meta?.network?.fetched_at || null,
      stale: Boolean(snapshot?.stale)
    }
  };
}

export function filterNodes(nodes, {
  tab = 'active',
  search = '',
  quickFilter = 'all',
  ispFilter = '',
  versionFilter = '',
  countryFilter = '',
  starredSet = new Set()
} = {}) {
  const term = String(search || '').trim().toLowerCase();
  return (nodes || []).filter((node) => {
    if (tab === 'active' && !node.isActive) return false;
    if (tab === 'eligible' && !node.isEligible) return false;
    if (tab === 'standby' && !node.isStandby) return false;
    if (tab === 'whitelisted' && !node.isWhitelisted) return false;
    if (tab === 'disabled' && !node.isDisabled) return false;

    if (quickFilter === 'starred' && !starredSet.has(node.nodeAddress)) return false;
    if (quickFilter === 'churn' && !node.isChurningOut && !node.isLikelyToJoin) return false;
    if (quickFilter === 'runebond' && !node.runebond?.available) return false;
    if (quickFilter === 'brune' && !node.brune?.isListed) return false;
    if (quickFilter === 'lagging' && node.healthState !== 'err' && node.healthState !== 'lag') return false;
    if (quickFilter === 'jailed' && !node.isJailed) return false;
    if (quickFilter === 'outdated' && node.isLatestVersion) return false;

    if (ispFilter && node.ispGroup !== ispFilter) return false;
    if (versionFilter && node.version !== versionFilter) return false;
    if (countryFilter && (node.countryCode || 'UNK') !== countryFilter) return false;

    if (!term) return true;
    if (term === 'runebond' && node.runebond?.available) return true;
    if (term === 'brune' && node.brune?.isListed) return true;
    if (term === 'censor' && node.operatorCensorFlag) return true;
    if (node.nodeAddress.toLowerCase().includes(term)) return true;
    if (node.operatorAddress.toLowerCase().includes(term)) return true;
    if (node.ipAddress.toLowerCase().includes(term)) return true;
    if (node.isp.toLowerCase().includes(term)) return true;
    if (node.ispGroup.toLowerCase().includes(term)) return true;
    if (node.countryCode.toLowerCase().includes(term)) return true;
    if (node.version.toLowerCase().includes(term)) return true;
    if (node.currentVault.toLowerCase().includes(term)) return true;
    if (node.preflightReason.toLowerCase().includes(term)) return true;
    if (node.providers.some((p) => p.address.toLowerCase().includes(term))) return true;
    return false;
  });
}

export function sortNodes(nodes, {
  field = 'totalBondRune',
  direction = 'desc',
  pinStarred = false,
  starredSet = new Set()
} = {}) {
  const dir = direction === 'asc' ? 1 : -1;
  return [...(nodes || [])].sort((a, b) => {
    if (pinStarred) {
      const aStar = starredSet.has(a.nodeAddress) ? 1 : 0;
      const bStar = starredSet.has(b.nodeAddress) ? 1 : 0;
      if (aStar !== bStar) return bStar - aStar;
    }

    let cmp = 0;
    switch (field) {
      case 'flags': {
        const score = (n) => (n.isChurningOut ? 10 : 0) + (n.isLikelyToJoin ? 8 : 0) + (n.isJailed ? 5 : 0) + (n.churnOutFlags.length);
        cmp = score(a) - score(b);
        break;
      }
      case 'nodeAddress':
        cmp = a.shortAddr.localeCompare(b.shortAddr);
        break;
      case 'isp':
        cmp = (a.ispGroup || 'zzz').localeCompare(b.ispGroup || 'zzz');
        break;
      case 'country':
        cmp = (a.countryCode || 'ZZZ').localeCompare(b.countryCode || 'ZZZ');
        break;
      case 'operator':
        cmp = a.operatorShort.localeCompare(b.operatorShort);
        break;
      case 'totalBondRune':
        cmp = a.totalBondRune - b.totalBondRune;
        break;
      case 'operatorFeePct':
        cmp = a.operatorFeePct - b.operatorFeePct;
        break;
      case 'currentAwardRune':
        cmp = a.currentAwardRune - b.currentAwardRune;
        break;
      case 'apr':
        cmp = (a.apr ?? -1) - (b.apr ?? -1);
        break;
      case 'apy':
        cmp = (a.apy ?? -1) - (b.apy ?? -1);
        break;
      case 'slashPoints':
        cmp = a.slashPoints - b.slashPoints;
        break;
      case 'ageDays':
        cmp = a.ageDays - b.ageDays;
        break;
      case 'version':
        cmp = compareSemver(a.version, b.version);
        break;
      case 'vault':
        cmp = (a.vaultShort || 'zzzz').localeCompare(b.vaultShort || 'zzzz');
        break;
      case 'health': {
        const rank = (n) => (n.healthState === 'err' ? 3 : n.healthState === 'lag' ? 2 : n.healthState === 'unknown' ? 1 : 0) * 100
          + n.unhealthyScanners.length * 10 + n.laggingChains.length;
        cmp = rank(a) - rank(b);
        break;
      }
      default:
        cmp = a.totalBondRune - b.totalBondRune;
    }

    if (cmp !== 0) return cmp * dir;
    return b.totalBondRune - a.totalBondRune || a.nodeAddress.localeCompare(b.nodeAddress);
  });
}

export function formatCompactRune(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  return `${sign}${Math.round(abs).toLocaleString('en-US')}`;
}

export function formatWholeRune(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  return Math.round(num).toLocaleString('en-US');
}

export function formatCompactUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
}

export function formatDurationShort(seconds) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0));
  const d = Math.floor(sec / 86_400);
  const h = Math.floor((sec % 86_400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export const formatCountdownTimer = sharedFormatCountdownTimer;
