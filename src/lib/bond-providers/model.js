/**
 * Pure THORChain Bond Providers analytics model.
 *
 * Derives live bond-provider concentration, operator vs. external bond floors,
 * Nakamoto-style node-majority coalitions, wallet size tiers ("Fee Paradox"),
 * fee economics & current-churn award splits, diversification/anchor fragility,
 * rujira-brune liquid bonding footprint, auto-payout adoption, and supply-side
 * operator fleets directly from the cached BooneTools `/network-snapshot`.
 */

import {
  BRUNE_CONTRACT_ADDRESS,
  resolveGovernanceParams,
  shortAddress
} from '../nodes/model.js';

export const BP_SCOPES = Object.freeze([
  { id: 'active', label: 'ACTIVE NODES' },
  { id: 'all', label: 'ALL BONDED' }
]);

export const KNOWN_BP_LABELS = Object.freeze({
  thor1lhufh0mwasa0lk9udppdegmvnkgqt08f0m9p5g: 'Treasury'
});

export function getKnownBpLabel(address) {
  return KNOWN_BP_LABELS[String(address || '').trim()] || '';
}

export const BP_QUICK_FILTERS = Object.freeze([
  { id: 'all', label: 'ALL' },
  { id: 'whales', label: 'WHALES ≥1M' },
  { id: 'direct-op', label: 'DIRECT OPS' },
  { id: 'high-fee', label: '≥99.99% FEE' },
  { id: 'white-label', label: 'WHITE-LABEL' },
  { id: 'multi-op', label: 'MULTI-OP (2+)' },
  { id: 'auto-payout', label: 'AUTO-PAYOUT' },
  { id: 'brune', label: 'bRUNE' },
  { id: 'standby-overlap', label: 'STANDBY' }
]);

export const WALLET_SIZE_TIERS = Object.freeze([
  { id: '5m+', label: '≥ 5M', shortLabel: '5M+', min: 5_000_000, max: Infinity },
  { id: '1m-5m', label: '1M – 5M', shortLabel: '1-5M', min: 1_000_000, max: 5_000_000 },
  { id: '500k-1m', label: '500K – 1M', shortLabel: '500K-1M', min: 500_000, max: 1_000_000 },
  { id: '100k-500k', label: '100K – 500K', shortLabel: '100-500K', min: 100_000, max: 500_000 },
  { id: '50k-100k', label: '50K – 100K', shortLabel: '50-100K', min: 50_000, max: 100_000 },
  { id: '10k-50k', label: '10K – 50K', shortLabel: '10-50K', min: 10_000, max: 50_000 },
  { id: '1k-10k', label: '1K – 10K', shortLabel: '1-10K', min: 1_000, max: 10_000 },
  { id: '<1k', label: '< 1K', shortLabel: '<1K', min: 0, max: 1_000 }
]);

export const NODE_POOL_COHORTS = Object.freeze([
  { id: 'solo', label: '1 BP (Solo)', min: 1, max: 1 },
  { id: 'small', label: '2 – 5 BPs (Private / Small)', min: 2, max: 5 },
  { id: 'mid', label: '6 – 15 BPs (Mid Pool)', min: 6, max: 15 },
  { id: 'large', label: '16 – 30 BPs (Large Pool)', min: 16, max: 30 },
  { id: 'mega', label: '31+ BPs (Mega Pool)', min: 31, max: Infinity }
]);

export const FEE_BUCKETS = Object.freeze([
  { id: '0', label: '0%', shortLabel: '0%', match: (bps) => bps === 0 },
  { id: '1-5', label: '1% – 5%', shortLabel: '1-5%', match: (bps) => bps > 0 && bps <= 500 },
  { id: '6-10', label: '6% – 10%', shortLabel: '10%', match: (bps) => bps > 500 && bps <= 1000 },
  { id: '11-16', label: '11% – 16%', shortLabel: '15-16%', match: (bps) => bps > 1000 && bps <= 1600 },
  { id: '17-20', label: '17% – 20%', shortLabel: '20%', match: (bps) => bps > 1600 && bps <= 2000 },
  { id: '21-50', label: '21% – 50%', shortLabel: '25%', match: (bps) => bps > 2000 && bps <= 5000 },
  { id: '51-99', label: '51% – 99.98%', shortLabel: '51-99%', match: (bps) => bps > 5000 && bps < 9999 },
  { id: '99.99-100', label: '99.99% – 100%', shortLabel: '99.99-100%', match: (bps) => bps >= 9999 }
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

export function medianOf(values = []) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeGini(values = []) {
  const positive = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  const n = positive.length;
  if (n <= 1) return 0;
  const total = positive.reduce((sum, v) => sum + v, 0);
  if (total <= 0) return 0;
  let weighted = 0;
  for (let i = 0; i < n; i += 1) {
    weighted += (2 * (i + 1) - n - 1) * positive[i];
  }
  return Math.max(0, Math.min(1, weighted / (n * total)));
}

export function computeHhi(values = []) {
  const positive = values.filter((v) => Number.isFinite(v) && v > 0);
  const total = positive.reduce((sum, v) => sum + v, 0);
  if (total <= 0) return { hhi: 0, effectiveN: 0 };
  let sumSq = 0;
  for (const v of positive) {
    const share = v / total;
    sumSq += share * share;
  }
  return {
    hhi: sumSq * 10_000,
    effectiveN: sumSq > 0 ? 1 / sumSq : 0
  };
}

export function countForThreshold(sortedDesc = [], total, fraction) {
  if (!sortedDesc.length || total <= 0) return 0;
  const target = total * fraction;
  let acc = 0;
  for (let i = 0; i < sortedDesc.length; i += 1) {
    acc += sortedDesc[i];
    if (acc >= target - 1e-9) return i + 1;
  }
  return sortedDesc.length;
}

export function isCosmWasmAddress(address) {
  const str = String(address || '').trim();
  return str.startsWith('thor1') && str.length >= 60;
}

export function classifyPayoutTarget(target, bondAddress) {
  const clean = String(target || '').trim();
  if (!clean || clean === bondAddress) return 'self';
  if (/^thor1[a-z0-9]{38,59}$/i.test(clean)) return 'address';
  return 'thorname';
}

export function shortMiddleAddress(address, head = 10, tail = 6) {
  const str = String(address || '').trim();
  if (!str) return '—';
  if (str.length <= head + tail + 2) return str;
  return `${str.slice(0, head)}…${str.slice(-tail)}`;
}

/**
 * Normalize raw `/thorchain/nodes` entries for bond-provider analysis.
 * Excludes empty `Unknown` 0-bond placeholder rows. Legacy nodes with bond > 0
 * and an empty `bond_providers.providers` list are attributed to their
 * `node_operator_address` (exact ThorNode behavior before pooled bonds).
 */
function normalizeRawNodes(rawNodes = [], bruneContract = BRUNE_CONTRACT_ADDRESS, minBondRune = 300_000) {
  const normalized = [];
  for (const raw of Array.isArray(rawNodes) ? rawNodes : []) {
    const nodeAddress = String(raw?.node_address || '').trim();
    const status = String(raw?.status || 'Unknown').trim();
    const totalBondE8 = toNonNegInt(raw?.total_bond);
    if (!nodeAddress && status.toLowerCase() === 'unknown' && totalBondE8 === 0) continue;
    if (!nodeAddress) continue;

    const operatorAddress = String(raw?.node_operator_address || '').trim();
    const feeBps = toNonNegInt(raw?.bond_providers?.node_operator_fee);
    const currentAwardRune = e8ToRune(raw?.current_award);
    const totalBondRune = totalBondE8 / 1e8;
    const preflightStatus = String(raw?.preflight_status?.status || '').trim();
    const version = String(raw?.version || '0.0.0').trim();
    const rawProviders = Array.isArray(raw?.bond_providers?.providers) ? raw.bond_providers.providers : [];

    const providerList = [];
    let legacyEmptyProviders = false;
    if (rawProviders.length === 0 && totalBondE8 > 0 && operatorAddress) {
      legacyEmptyProviders = true;
      providerList.push({
        bondAddress: operatorAddress,
        bondE8: totalBondE8,
        bondRune: totalBondRune,
        bps: 0,
        payoutTarget: '',
        isOwnOperator: true,
        isBrune: operatorAddress === bruneContract,
        isLegacyImplied: true,
        nodeSharePct: 0,
        proRataAwardRune: 0
      });
    } else {
      for (const p of rawProviders) {
        const addr = String(p?.bond_address || '').trim();
        if (!addr) continue;
        const bondE8 = toNonNegInt(p?.bond);
        const bondRune = bondE8 / 1e8;
        const bps = toNonNegInt(p?.bps);
        const payoutTarget = String(p?.payout_target || '').trim();
        providerList.push({
          bondAddress: addr,
          bondE8,
          bondRune,
          bps,
          payoutTarget,
          isOwnOperator: addr === operatorAddress,
          isBrune: addr === bruneContract,
          isLegacyImplied: false,
          nodeSharePct: 0,
          proRataAwardRune: 0
        });
      }
    }

    const fundedProviders = providerList
      .filter((p) => p.bondE8 > 0)
      .sort((a, b) => b.bondE8 - a.bondE8);
    const whitelistedZeroCount = providerList.length - fundedProviders.length;
    const providerSumE8 = fundedProviders.reduce((sum, p) => sum + p.bondE8, 0);
    const effectiveTotalBondE8 = providerSumE8 > 0 ? providerSumE8 : totalBondE8;
    const effectiveTotalBondRune = effectiveTotalBondE8 / 1e8;

    const ownOpBondE8 = fundedProviders
      .filter((p) => p.isOwnOperator)
      .reduce((sum, p) => sum + p.bondE8, 0);
    const ownOpBondRune = ownOpBondE8 / 1e8;

    const topProvider = fundedProviders[0] || null;
    const top1SharePct = topProvider && effectiveTotalBondE8 > 0
      ? (topProvider.bondE8 / effectiveTotalBondE8) * 100
      : 0;

    // Protocol reward split (ThorNode BondProviders):
    // node_operator_fee / 10000 goes to operator first; remainder splits pro-rata by bond.
    const feeFraction = Math.min(1, feeBps / 10_000);
    const operatorFeeAwardRune = currentAwardRune * feeFraction;
    const remainingAwardRune = Math.max(0, currentAwardRune - operatorFeeAwardRune);
    for (const p of providerList) {
      p.nodeSharePct = effectiveTotalBondE8 > 0 ? (p.bondE8 / effectiveTotalBondE8) * 100 : 0;
      p.proRataAwardRune = effectiveTotalBondE8 > 0
        ? remainingAwardRune * (p.bondE8 / effectiveTotalBondE8)
        : 0;
    }

    const statusLower = status.toLowerCase();
    const isActive = statusLower === 'active';
    const isStandby = statusLower === 'standby';
    const isReadyStandby = isStandby && preflightStatus.toLowerCase() === 'ready' && totalBondRune >= minBondRune;

    normalized.push({
      nodeAddress,
      shortNode: shortAddress(nodeAddress),
      status,
      statusLower,
      isActive,
      isStandby,
      isReadyStandby,
      preflightStatus,
      version,
      ipAddress: String(raw?.ip_address || '').trim(),
      currentVault: raw?.current_vault ? String(raw.current_vault) : null,
      operatorAddress,
      shortOperator: shortAddress(operatorAddress),
      totalBondE8: effectiveTotalBondE8,
      totalBondRune: effectiveTotalBondRune,
      ownOpBondE8,
      ownOpBondRune,
      ownOpSharePct: effectiveTotalBondE8 > 0 ? (ownOpBondE8 / effectiveTotalBondE8) * 100 : 0,
      feeBps,
      feePct: feeBps / 100,
      isHighFee: feeBps >= 9999,
      currentAwardRune,
      operatorFeeAwardRune,
      remainingAwardRune,
      providers: providerList,
      fundedProviders,
      fundedCount: fundedProviders.length,
      whitelistedCount: providerList.length,
      whitelistedZeroCount,
      top1ProviderAddress: topProvider?.bondAddress || '',
      top1SharePct,
      legacyEmptyProviders
    });
  }
  return normalized;
}

/**
 * Exact minimum number of BPs required to control >50% of bond on >= targetNodes
 * Active nodes (Nakamoto-style node-majority coalition).
 *
 * Uses forced-core pruning from the exact bipartite coverage graph:
 * 1. Prune single-node BPs (they can improve surplus by at most 0: +1 node for +1 BP).
 * 2. Force any BP indispensable to a remaining multi-node-coverable node.
 * 3. Solve exact maximum coverage curve best[k] over the forced core via DFS when M <= 22,
 *    or greedy marginal-gain fallback if the core ever exceeds 22 BPs.
 * 4. Extend beyond the core 1-for-1 using single-node anchor BPs.
 */
export function solveNodeMajorityCoalition(activeNodes = [], {
  excludeBrune = false,
  excludeOwnOp = false,
  bruneContract = BRUNE_CONTRACT_ADDRESS
} = {}) {
  const n = activeNodes.length;
  if (n === 0) {
    return {
      totalNodes: 0,
      thresholds: { oneThird: null, half: null, twoThirds: null },
      naiveTopNForTwoThirds: null,
      coreCount: 0,
      coreCoveredNodes: 0,
      exact: true
    };
  }

  const targetOneThird = Math.floor(n / 3) + 1; // > 1/3 (BFT halt)
  const targetHalf = Math.floor(n / 2) + 1;     // > 1/2 (simple majority)
  const targetTwoThirds = Math.ceil((2 * n) / 3); // >= 2/3 (BFT supermajority)

  const nodeProvs = [];
  const nodeThresh = [];
  const bpTotalBond = new Map();
  let totalActiveBond = 0;

  for (const node of activeNodes) {
    const tb = node.totalBondE8;
    totalActiveBond += tb;
    const thresh = Math.floor(tb / 2) + 1; // strict > 50%
    nodeThresh.push(thresh);
    const provs = [];
    for (const p of node.fundedProviders) {
      if (excludeBrune && p.bondAddress === bruneContract) continue;
      if (excludeOwnOp && p.isOwnOperator) continue;
      provs.push({ addr: p.bondAddress, bond: p.bondE8 });
      bpTotalBond.set(p.bondAddress, (bpTotalBond.get(p.bondAddress) || 0) + p.bondE8);
    }
    nodeProvs.push(provs);
  }

  // Naive baseline: Top-N BPs sorted by total bond.
  const sortedByBond = [...bpTotalBond.entries()].sort((a, b) => b[1] - a[1]).map(([addr]) => addr);
  let naiveTopNForTwoThirds = null;
  let naiveBondShareForTwoThirds = null;
  const naiveSet = new Set();
  for (let k = 0; k < sortedByBond.length; k += 1) {
    naiveSet.add(sortedByBond[k]);
    let covered = 0;
    for (let i = 0; i < n; i += 1) {
      let s = 0;
      for (const p of nodeProvs[i]) {
        if (naiveSet.has(p.addr)) s += p.bond;
      }
      if (s >= nodeThresh[i]) covered += 1;
    }
    if (covered >= targetTwoThirds) {
      naiveTopNForTwoThirds = k + 1;
      let sumBond = 0;
      for (const addr of naiveSet) sumBond += bpTotalBond.get(addr) || 0;
      naiveBondShareForTwoThirds = totalActiveBond > 0 ? (sumBond / totalActiveBond) * 100 : 0;
      break;
    }
  }

  // Forced-core reduction for multi-node surplus.
  const forced = new Set();
  const remNeed = [...nodeThresh];
  const remNodes = new Set(Array.from({ length: n }, (_, i) => i));
  const remBps = new Set(bpTotalBond.keys());

  while (true) {
    let changed = false;
    for (const i of [...remNodes]) {
      if (remNeed[i] <= 0) {
        remNodes.delete(i);
        changed = true;
        continue;
      }
      let avail = 0;
      for (const p of nodeProvs[i]) {
        if (remBps.has(p.addr)) avail += p.bond;
      }
      if (avail < remNeed[i]) {
        remNodes.delete(i);
        changed = true;
      }
    }
    const freq = new Map();
    for (const i of remNodes) {
      for (const p of nodeProvs[i]) {
        if (remBps.has(p.addr)) freq.set(p.addr, (freq.get(p.addr) || 0) + 1);
      }
    }
    for (const addr of [...remBps]) {
      if ((freq.get(addr) || 0) <= 1) {
        remBps.delete(addr);
        changed = true;
      }
    }
    if (changed) continue;

    const toForce = new Set();
    for (const i of remNodes) {
      let tot = 0;
      for (const p of nodeProvs[i]) {
        if (remBps.has(p.addr)) tot += p.bond;
      }
      for (const p of nodeProvs[i]) {
        if (remBps.has(p.addr) && p.bond >= remNeed[i] && (tot - p.bond) < remNeed[i]) {
          toForce.add(p.addr);
        }
      }
    }
    if (toForce.size > 0) {
      for (const addr of toForce) {
        forced.add(addr);
        remBps.delete(addr);
        for (const i of remNodes) {
          for (const p of nodeProvs[i]) {
            if (p.addr === addr) remNeed[i] -= p.bond;
          }
        }
      }
      continue;
    }
    break;
  }

  // Use the forced multi-node core for exact subset optimization.
  // Any node not yet covered by the forced core is then checked for 1-BP completion
  // (using its residual threshold after the optimal forced core subset).
  const candidateSet = new Set(forced);
  const coreCoveredIndices = [];
  for (let i = 0; i < n; i += 1) {
    let sum = 0;
    for (const p of nodeProvs[i]) {
      if (candidateSet.has(p.addr)) sum += p.bond;
    }
    if (sum >= nodeThresh[i]) coreCoveredIndices.push(i);
  }

  const candidateList = [...candidateSet].sort((a, b) => (bpTotalBond.get(b) || 0) - (bpTotalBond.get(a) || 0));
  const m = candidateList.length;
  const idxMap = new Map(candidateList.map((addr, idx) => [addr, idx]));
  const nodeTermsByBp = Array.from({ length: m }, () => []);
  const remTh = coreCoveredIndices.map((i) => nodeThresh[i]);

  coreCoveredIndices.forEach((nodeIdx, localIdx) => {
    for (const p of nodeProvs[nodeIdx]) {
      const bi = idxMap.get(p.addr);
      if (bi !== undefined) nodeTermsByBp[bi].push([localIdx, p.bond]);
    }
  });

  // Max coverage array best[k] for k = 0..m (plus min bond tie-break & chosen mask for exact DFS).
  const best = new Array(m + 1).fill(0);
  const bestBond = new Array(m + 1).fill(Infinity);
  const bestMask = new Array(m + 1).fill(0);
  const exact = m <= 22;

  if (exact) {
    const bpBonds = candidateList.map((addr) => bpTotalBond.get(addr) || 0);
    const dfs = (bi, used, cov, bondSum, mask) => {
      if (cov > best[used] || (cov === best[used] && bondSum < bestBond[used])) {
        best[used] = cov;
        bestBond[used] = bondSum;
        bestMask[used] = mask;
      }
      if (bi === m) return;
      let newly = 0;
      const terms = nodeTermsByBp[bi];
      for (let t = 0; t < terms.length; t += 1) {
        const [ni, b] = terms[t];
        const wasOpen = remTh[ni] > 0;
        remTh[ni] -= b;
        if (wasOpen && remTh[ni] <= 0) newly += 1;
      }
      dfs(bi + 1, used + 1, cov + newly, bondSum + bpBonds[bi], mask | (1 << bi));
      for (let t = 0; t < terms.length; t += 1) {
        const [ni, b] = terms[t];
        remTh[ni] += b;
      }
      dfs(bi + 1, used, cov, bondSum, mask);
    };
    dfs(0, 0, 0, 0, 0);
  } else {
    const usedSet = new Set();
    const curNeed = [...remTh];
    let curCov = 0;
    let curBond = 0;
    for (let step = 1; step <= m; step += 1) {
      let pick = -1;
      let pickGain = -1;
      let pickFrac = -1;
      for (let bi = 0; bi < m; bi += 1) {
        if (usedSet.has(bi)) continue;
        let gain = 0;
        let frac = 0;
        for (const [ni, b] of nodeTermsByBp[bi]) {
          if (curNeed[ni] > 0) {
            if (b >= curNeed[ni]) gain += 1;
            frac += Math.min(1, b / curNeed[ni]);
          }
        }
        if (gain > pickGain || (gain === pickGain && frac > pickFrac)) {
          pick = bi;
          pickGain = gain;
          pickFrac = frac;
        }
      }
      if (pick < 0) break;
      usedSet.add(pick);
      curBond += bpTotalBond.get(candidateList[pick]) || 0;
      for (const [ni, b] of nodeTermsByBp[pick]) {
        const wasOpen = curNeed[ni] > 0;
        curNeed[ni] -= b;
        if (wasOpen && curNeed[ni] <= 0) curCov += 1;
      }
      best[step] = curCov;
      bestBond[step] = curBond;
    }
  }

  let maxSurplusK = 0;
  let maxSurplus = 0;
  for (let k = 0; k <= m; k += 1) {
    const s = best[k] - k;
    if (s > maxSurplus || (s === maxSurplus && bestBond[k] < bestBond[maxSurplusK])) {
      maxSurplus = s;
      maxSurplusK = k;
    }
  }

  // Reconstruct the chosen max-surplus core BPs, then find every remaining node
  // coverable by 1 additional BP (accounting for residual bond already contributed by the core!).
  const chosenCoreSet = new Set();
  if (exact) {
    for (let bi = 0; bi < m; bi += 1) {
      if ((bestMask[maxSurplusK] & (1 << bi)) !== 0) chosenCoreSet.add(candidateList[bi]);
    }
  } else {
    for (const addr of candidateList.slice(0, maxSurplusK)) chosenCoreSet.add(addr);
  }

  const oneBpAwayBonds = [];
  const multiBpExtras = [];
  for (let i = 0; i < n; i += 1) {
    let coreSum = 0;
    const outside = [];
    for (const p of nodeProvs[i]) {
      if (chosenCoreSet.has(p.addr)) coreSum += p.bond;
      else outside.push(p);
    }
    const residual = nodeThresh[i] - coreSum;
    if (residual <= 0) continue;

    // Check if any single outside BP covers the residual need on node i.
    let bestAnchorBond = Infinity;
    for (const p of outside) {
      if (p.bond >= residual) {
        const bpTotal = bpTotalBond.get(p.addr) || p.bond;
        if (bpTotal < bestAnchorBond) bestAnchorBond = bpTotal;
      }
    }
    if (Number.isFinite(bestAnchorBond)) {
      oneBpAwayBonds.push(bestAnchorBond);
    } else {
      // Track minimum outside BPs (2+) needed if 1-for-1 anchors alone aren't enough.
      outside.sort((a, b) => b.bond - a.bond);
      let acc = 0;
      let cnt = 0;
      let bpSum = 0;
      for (const p of outside) {
        acc += p.bond;
        cnt += 1;
        bpSum += bpTotalBond.get(p.addr) || p.bond;
        if (acc >= residual) {
          multiBpExtras.push({ bps: cnt, bond: bpSum });
          break;
        }
      }
    }
  }
  oneBpAwayBonds.sort((a, b) => a - b);
  multiBpExtras.sort((a, b) => a.bps - b.bps || a.bond - b.bond);

  const maxTotalCoverable = best[maxSurplusK] + oneBpAwayBonds.length + multiBpExtras.length;

  function resolveTarget(target) {
    for (let k = 1; k <= m; k += 1) {
      if (best[k] >= target) {
        return {
          targetNodes: target,
          minBps: k,
          coveredNodes: best[k],
          minBondRune: Number.isFinite(bestBond[k]) ? bestBond[k] / 1e8 : null,
          minBondPct: Number.isFinite(bestBond[k]) && totalActiveBond > 0
            ? (bestBond[k] / totalActiveBond) * 100
            : null
        };
      }
    }
    const extraNeeded = target - best[maxSurplusK];
    if (extraNeeded <= oneBpAwayBonds.length) {
      let extraBond = 0;
      for (let i = 0; i < extraNeeded; i += 1) extraBond += oneBpAwayBonds[i];
      const totalBondE8 = (Number.isFinite(bestBond[maxSurplusK]) ? bestBond[maxSurplusK] : 0) + extraBond;
      return {
        targetNodes: target,
        minBps: maxSurplusK + extraNeeded,
        coveredNodes: target,
        minBondRune: totalBondE8 / 1e8,
        minBondPct: totalActiveBond > 0 ? (totalBondE8 / totalActiveBond) * 100 : null
      };
    }
    if (extraNeeded <= oneBpAwayBonds.length + multiBpExtras.length) {
      let extraBps = oneBpAwayBonds.length;
      let extraBond = oneBpAwayBonds.reduce((s, v) => s + v, 0);
      const stillNeeded = extraNeeded - oneBpAwayBonds.length;
      for (let i = 0; i < stillNeeded; i += 1) {
        extraBps += multiBpExtras[i].bps;
        extraBond += multiBpExtras[i].bond;
      }
      const totalBondE8 = (Number.isFinite(bestBond[maxSurplusK]) ? bestBond[maxSurplusK] : 0) + extraBond;
      return {
        targetNodes: target,
        minBps: maxSurplusK + extraBps,
        coveredNodes: target,
        minBondRune: totalBondE8 / 1e8,
        minBondPct: totalActiveBond > 0 ? (totalBondE8 / totalActiveBond) * 100 : null
      };
    }
    return {
      targetNodes: target,
      minBps: null,
      coveredNodes: maxTotalCoverable,
      minBondRune: null,
      minBondPct: null
    };
  }

  return {
    totalNodes: n,
    thresholds: {
      oneThird: resolveTarget(targetOneThird),
      half: resolveTarget(targetHalf),
      twoThirds: resolveTarget(targetTwoThirds)
    },
    naiveTopNForTwoThirds,
    naiveBondShareForTwoThirds,
    coreCount: m,
    coreCoveredNodes: coreCoveredIndices.length,
    maxSurplus,
    exact
  };
}

function resolveSnapshotHeight(snapshot = {}) {
  const rows = Array.isArray(snapshot?.lastblock) ? snapshot.lastblock : [];
  for (const row of rows) {
    const h = toNonNegInt(row?.thorchain);
    if (h > 0) return h;
  }
  return 0;
}

function buildConcentrationSummary(sortedDesc = [], totalRune = 0) {
  const { hhi, effectiveN } = computeHhi(sortedDesc);
  const gini = computeGini(sortedDesc);
  const topShare = (k) => {
    if (totalRune <= 0 || !sortedDesc.length) return 0;
    let sum = 0;
    const limit = Math.min(k, sortedDesc.length);
    for (let i = 0; i < limit; i += 1) sum += sortedDesc[i];
    return (sum / totalRune) * 100;
  };
  return {
    count: sortedDesc.length,
    totalRune,
    gini,
    hhi,
    effectiveN,
    top1Pct: topShare(1),
    top5Pct: topShare(5),
    top10Pct: topShare(10),
    top17Pct: topShare(17),
    top25Pct: topShare(25),
    top35Pct: topShare(35),
    top50Pct: topShare(50),
    top100Pct: topShare(100),
    bpsFor33: countForThreshold(sortedDesc, totalRune, 1 / 3),
    bpsFor50: countForThreshold(sortedDesc, totalRune, 0.5),
    bpsFor667: countForThreshold(sortedDesc, totalRune, 2 / 3)
  };
}

/**
 * Build the complete live Bond Providers dashboard model from `/network-snapshot`.
 */
export function buildBondProvidersModel(snapshot = {}, {
  scope = 'active',
  excludeBrune = false,
  liveHeight = 0
} = {}) {
  const governance = resolveGovernanceParams(snapshot?.mimir, snapshot?.constants);
  const bruneContract = String(snapshot?.brune_nodes?.contract || BRUNE_CONTRACT_ADDRESS).trim() || BRUNE_CONTRACT_ADDRESS;
  const runePriceUsd = e8ToRune(snapshot?.network?.rune_price_in_tor);
  const effectiveSecurityBondRune = e8ToRune(snapshot?.network?.effective_security_bond);
  const vaultsLiquidityRune = e8ToRune(snapshot?.network?.vaults_liquidity_rune);
  const snapshotHeight = resolveSnapshotHeight(snapshot);
  const currentHeight = Math.max(snapshotHeight, toNonNegInt(liveHeight));

  const allNodes = normalizeRawNodes(snapshot?.nodes, bruneContract, governance.minimumBondRune);
  const activeNodes = allNodes.filter((n) => n.isActive);
  const readyStandbyNodes = allNodes.filter((n) => n.isReadyStandby);
  const standbyNodes = allNodes.filter((n) => n.isStandby);
  const otherNodes = allNodes.filter((n) => !n.isActive && !n.isStandby);

  const scopedNodes = scope === 'all' ? allNodes : activeNodes;

  // Identify real operators (operating an Active node OR a Ready Standby node >= minBond with non-0.0.0 version)
  // vs any node_operator_address in the entire list (to explicitly flag false-positive cross-op addresses).
  const realOperatorSet = new Set();
  const activeOperatorSet = new Set();
  const anyOperatorSet = new Set();
  const operatorNodesMap = new Map();

  for (const node of allNodes) {
    if (!node.operatorAddress) continue;
    anyOperatorSet.add(node.operatorAddress);
    if (!operatorNodesMap.has(node.operatorAddress)) operatorNodesMap.set(node.operatorAddress, []);
    operatorNodesMap.get(node.operatorAddress).push(node);
    if (node.isActive) {
      activeOperatorSet.add(node.operatorAddress);
      realOperatorSet.add(node.operatorAddress);
    } else if (node.isReadyStandby && node.version !== '0.0.0') {
      realOperatorSet.add(node.operatorAddress);
    }
  }

  // Aggregate status breakdown table (always computed across all statuses for context).
  const statusGroups = [
    { id: 'active', label: 'Active', nodes: activeNodes },
    { id: 'standby-ready', label: 'Standby (Ready)', nodes: readyStandbyNodes },
    { id: 'standby-all', label: 'Standby (All)', nodes: standbyNodes },
    { id: 'other', label: 'Disabled + Whitelisted', nodes: otherNodes },
    { id: 'all', label: 'All Bonded Nodes', nodes: allNodes }
  ].map((g) => {
    const totalRune = g.nodes.reduce((sum, n) => sum + n.totalBondRune, 0);
    const directOpRune = g.nodes.reduce((sum, n) => sum + n.ownOpBondRune, 0);
    const extRune = Math.max(0, totalRune - directOpRune);
    return {
      id: g.id,
      label: g.label,
      nodeCount: g.nodes.length,
      totalBondRune: totalRune,
      totalBondUsd: totalRune * runePriceUsd,
      directOpRune,
      directOpPct: safeDiv(directOpRune, totalRune) * 100,
      externalPct: safeDiv(extRune, totalRune) * 100
    };
  });

  // Aggregate per-BP positions across ALL nodes (keeping scoped vs standby/other separate per BP).
  const bpMap = new Map();
  const getOrCreateBp = (address) => {
    let entry = bpMap.get(address);
    if (!entry) {
      entry = {
        address,
        shortAddr: shortAddress(address),
        midAddr: shortMiddleAddress(address),
        isBrune: address === bruneContract,
        isCosmWasm: isCosmWasmAddress(address),
        isDirectActiveOp: activeOperatorSet.has(address),
        isRealOp: realOperatorSet.has(address),
        isAnyOp: anyOperatorSet.has(address),
        scopedBondRune: 0,
        activeBondRune: 0,
        standbyOtherBondRune: 0,
        allBondRune: 0,
        ownOpScopedBondRune: 0,
        highFeeNonOpScopedBondRune: 0,
        commercialExtBondRune: 0,
        commercialExtFeeWeighted: 0,
        allScopedFeeWeighted: 0,
        estChurnAwardRune: 0,
        autoPayoutBondRune: 0,
        effectiveAutoPayoutWeightRune: 0,
        autoPayoutPositions: 0,
        payoutTargets: new Set(),
        scopedNodes: [],
        allPositions: [],
        scopedOperators: new Set(),
        allOperators: new Set(),
        soloMajorityNodeCount: 0,
        whiteLabelNodeCount: 0,
        whitelistedZeroScoped: 0
      };
      bpMap.set(address, entry);
    }
    return entry;
  };

  let totalScopedBondRune = 0;
  let totalFundedPositions = 0;
  let totalWhitelistedZeroPositions = 0;
  let directOpBondRune = 0;
  let realCrossOpBondRune = 0;
  let falsePositiveCrossOpBondRune = 0;
  let highFeeNonOpBondRune = 0;
  let totalCurrentAwardRune = 0;
  let totalOpFeeAwardRune = 0;
  let totalOpOwnProRataAwardRune = 0;
  let totalExternalNetAwardRune = 0;
  let commercialExtBondTotal = 0;
  let commercialExtFeeNumerator = 0;
  let allExtBondTotal = 0;
  let allExtFeeNumerator = 0;
  let allScopedFeeNumerator = 0;

  const autoPayoutRecords = [];
  const falsePositiveCrossOpMap = new Map();

  for (const node of allNodes) {
    const inScope = scope === 'all' ? true : node.isActive;
    if (inScope) {
      totalScopedBondRune += node.totalBondRune;
      totalFundedPositions += node.fundedCount;
      totalWhitelistedZeroPositions += node.whitelistedZeroCount;
      directOpBondRune += node.ownOpBondRune;
      totalCurrentAwardRune += node.currentAwardRune;
      totalOpFeeAwardRune += node.operatorFeeAwardRune;
      allScopedFeeNumerator += node.totalBondRune * node.feePct;
    }

    for (const p of node.providers) {
      const bp = getOrCreateBp(p.bondAddress);
      const isFunded = p.bondE8 > 0;
      const targetType = p.bps > 0 || p.payoutTarget ? classifyPayoutTarget(p.payoutTarget, p.bondAddress) : 'none';
      const hasAutoPayout = isFunded && (p.bps > 0 || Boolean(p.payoutTarget));

      const posRecord = {
        nodeAddress: node.nodeAddress,
        shortNode: node.shortNode,
        nodeStatus: node.status,
        isActiveNode: node.isActive,
        operatorAddress: node.operatorAddress,
        shortOperator: node.shortOperator,
        bondRune: p.bondRune,
        bondUsd: p.bondRune * runePriceUsd,
        nodeTotalBondRune: node.totalBondRune,
        nodeSharePct: p.nodeSharePct,
        feeBps: node.feeBps,
        feePct: node.feePct,
        isOwnOperator: p.isOwnOperator,
        isHighFee: node.isHighFee,
        proRataAwardRune: p.proRataAwardRune,
        bps: p.bps,
        payoutPct: p.bps / 100,
        payoutTarget: p.payoutTarget,
        targetType,
        hasAutoPayout,
        isLegacyImplied: p.isLegacyImplied
      };
      bp.allPositions.push(posRecord);
      if (isFunded) {
        bp.allBondRune += p.bondRune;
        if (node.isActive) bp.activeBondRune += p.bondRune;
        else bp.standbyOtherBondRune += p.bondRune;
        if (node.operatorAddress) bp.allOperators.add(node.operatorAddress);
      }

      if (!inScope) continue;

      if (!isFunded) {
        bp.whitelistedZeroScoped += 1;
        continue;
      }

      bp.scopedBondRune += p.bondRune;
      bp.scopedNodes.push(posRecord);
      if (node.operatorAddress) bp.scopedOperators.add(node.operatorAddress);
      bp.allScopedFeeWeighted += p.bondRune * node.feePct;
      bp.estChurnAwardRune += p.proRataAwardRune;
      if (p.nodeSharePct >= 50) bp.soloMajorityNodeCount += 1;
      if (p.nodeSharePct >= 99 && !p.isOwnOperator && !node.isHighFee) bp.whiteLabelNodeCount += 1;

      if (p.isOwnOperator) {
        bp.ownOpScopedBondRune += p.bondRune;
        totalOpOwnProRataAwardRune += p.proRataAwardRune;
      } else {
        totalExternalNetAwardRune += p.proRataAwardRune;
        allExtBondTotal += p.bondRune;
        allExtFeeNumerator += p.bondRune * node.feePct;

        if (node.isHighFee) {
          highFeeNonOpBondRune += p.bondRune;
          bp.highFeeNonOpScopedBondRune += p.bondRune;
        } else {
          commercialExtBondTotal += p.bondRune;
          commercialExtFeeNumerator += p.bondRune * node.feePct;
          bp.commercialExtBondRune += p.bondRune;
          bp.commercialExtFeeWeighted += p.bondRune * node.feePct;

          if (realOperatorSet.has(p.bondAddress)) {
            realCrossOpBondRune += p.bondRune;
          } else if (anyOperatorSet.has(p.bondAddress)) {
            falsePositiveCrossOpBondRune += p.bondRune;
            falsePositiveCrossOpMap.set(
              p.bondAddress,
              (falsePositiveCrossOpMap.get(p.bondAddress) || 0) + p.bondRune
            );
          }
        }
      }

      if (hasAutoPayout) {
        bp.autoPayoutPositions += 1;
        bp.autoPayoutBondRune += p.bondRune;
        const routedWeight = p.bondRune * (p.bps / 10_000);
        bp.effectiveAutoPayoutWeightRune += routedWeight;
        if (p.payoutTarget) bp.payoutTargets.add(p.payoutTarget);
        autoPayoutRecords.push({
          bondAddress: p.bondAddress,
          shortAddr: shortAddress(p.bondAddress),
          midAddr: shortMiddleAddress(p.bondAddress),
          knownLabel: getKnownBpLabel(p.bondAddress),
          nodeAddress: node.nodeAddress,
          shortNode: node.shortNode,
          nodeStatus: node.status,
          bondRune: p.bondRune,
          bondUsd: p.bondRune * runePriceUsd,
          bps: p.bps,
          payoutPct: p.bps / 100,
          routedWeightRune: routedWeight,
          payoutTarget: p.payoutTarget,
          targetType,
          isFullSweep: p.bps >= 10_000
        });
      }
    }
  }

  // Add operator fee award cut to direct operator BP entries (if they appear in bpMap)
  // while keeping bp.estChurnAwardRune as their net BP award and tracking opFeeAward separately.
  const operatorFeeCutByAddr = new Map();
  for (const node of scopedNodes) {
    if (!node.operatorAddress) continue;
    operatorFeeCutByAddr.set(
      node.operatorAddress,
      (operatorFeeCutByAddr.get(node.operatorAddress) || 0) + node.operatorFeeAwardRune
    );
  }

  // Finalize funded BP list for the selected scope.
  const allWhitelistedCount = [...bpMap.values()].filter(
    (bp) => bp.scopedBondRune > 0 || bp.whitelistedZeroScoped > 0
  ).length;

  const fundedBps = [...bpMap.values()]
    .filter((bp) => bp.scopedBondRune > 0)
    .sort((a, b) => b.scopedBondRune - a.scopedBondRune)
    .map((bp, index) => {
      const sharePct = safeDiv(bp.scopedBondRune, totalScopedBondRune) * 100;
      const wAvgFeePct = safeDiv(bp.allScopedFeeWeighted, bp.scopedBondRune);
      const commercialWAvgFeePct = bp.commercialExtBondRune > 0
        ? bp.commercialExtFeeWeighted / bp.commercialExtBondRune
        : null;
      const isDirectSoloOp = bp.ownOpScopedBondRune >= bp.scopedBondRune * 0.999;
      const isHighFeeOnly = !isDirectSoloOp && bp.highFeeNonOpScopedBondRune >= bp.scopedBondRune * 0.999;
      const isHighFeeMixed = !isDirectSoloOp && bp.highFeeNonOpScopedBondRune > 0;
      const hasWhiteLabel = bp.whiteLabelNodeCount > 0;

      const knownLabel = getKnownBpLabel(bp.address);

      let roleTag = 'EXTERNAL';
      let roleLabel = 'External BP';
      if (bp.isBrune) {
        roleTag = 'bRUNE';
        roleLabel = 'CosmWasm Liquid Bond (rujira-brune)';
      } else if (knownLabel) {
        roleTag = knownLabel.toUpperCase();
        roleLabel = `THORChain ${knownLabel}`;
      } else if (isDirectSoloOp) {
        roleTag = 'SOLO OP';
        roleLabel = 'Direct self-bonded operator';
      } else if (bp.ownOpScopedBondRune > 0) {
        roleTag = 'OP + BP';
        roleLabel = bp.ownOpScopedBondRune >= bp.scopedBondRune * 0.5
          ? 'Node operator (majority self-bond)'
          : 'Node operator + external positions';
      } else if (isHighFeeOnly) {
        roleTag = '100% FEE';
        roleLabel = '≥99.99%-fee cold wallet';
      } else if (hasWhiteLabel) {
        roleTag = 'WHITE-LABEL';
        roleLabel = `White-label backer (${bp.whiteLabelNodeCount} node${bp.whiteLabelNodeCount > 1 ? 's' : ''} ≥99%)`;
      } else if (bp.scopedBondRune >= 1_000_000) {
        roleTag = 'WHALE';
        roleLabel = isHighFeeMixed
          ? 'External whale (mixed commercial + ≥99.99% fee)'
          : bp.scopedOperators.size === 1 && bp.scopedNodes.length > 1
            ? 'External whale (single operator fleet)'
            : 'External whale';
      } else if (bp.scopedBondRune >= 100_000) {
        roleLabel = bp.scopedOperators.size > 1 ? 'Mid/large diversified BP' : 'Mid/large BP';
      }

      const sortedPositions = [...bp.allPositions].sort((a, b) => b.bondRune - a.bondRune);

      return {
        rank: index + 1,
        address: bp.address,
        shortAddr: bp.shortAddr,
        midAddr: bp.midAddr,
        knownLabel,
        isBrune: bp.isBrune,
        isCosmWasm: bp.isCosmWasm,
        isDirectOp: bp.ownOpScopedBondRune > 0,
        isDirectSoloOp,
        isHighFee: isHighFeeMixed,
        isWhiteLabel: hasWhiteLabel,
        hasAutoPayout: bp.autoPayoutPositions > 0,
        hasStandbyOverlap: bp.activeBondRune > 0 && bp.standbyOtherBondRune > 0,
        isWhale: bp.scopedBondRune >= 1_000_000,
        scopedBondRune: bp.scopedBondRune,
        scopedBondUsd: bp.scopedBondRune * runePriceUsd,
        sharePct,
        activeBondRune: bp.activeBondRune,
        standbyOtherBondRune: bp.standbyOtherBondRune,
        allBondRune: bp.allBondRune,
        ownOpScopedBondRune: bp.ownOpScopedBondRune,
        highFeeNonOpScopedBondRune: bp.highFeeNonOpScopedBondRune,
        commercialExtBondRune: bp.commercialExtBondRune,
        scopedNodeCount: bp.scopedNodes.length,
        uniqueOperatorCount: bp.scopedOperators.size,
        wAvgFeePct,
        commercialWAvgFeePct,
        estChurnAwardRune: bp.estChurnAwardRune,
        estChurnAwardUsd: bp.estChurnAwardRune * runePriceUsd,
        operatorFeeCutRune: operatorFeeCutByAddr.get(bp.address) || 0,
        autoPayoutPositions: bp.autoPayoutPositions,
        autoPayoutBondRune: bp.autoPayoutBondRune,
        effectiveAutoPayoutWeightRune: bp.effectiveAutoPayoutWeightRune,
        payoutTargets: [...bp.payoutTargets],
        soloMajorityNodeCount: bp.soloMajorityNodeCount,
        whiteLabelNodeCount: bp.whiteLabelNodeCount,
        whitelistedZeroScoped: bp.whitelistedZeroScoped,
        roleTag,
        roleLabel,
        positions: sortedPositions
      };
    });

  // Concentration metrics (both all funded BPs and excluding rujira-brune / EOAs only).
  const allBondVector = fundedBps.map((bp) => bp.scopedBondRune);
  const nonBruneBps = fundedBps.filter((bp) => !bp.isBrune);
  const nonBruneBondVector = nonBruneBps.map((bp) => bp.scopedBondRune);
  const nonBruneTotalRune = nonBruneBondVector.reduce((s, v) => s + v, 0);

  const concentrationAll = buildConcentrationSummary(allBondVector, totalScopedBondRune);
  const concentrationNoBruneOfNonBrune = buildConcentrationSummary(nonBruneBondVector, nonBruneTotalRune);
  const bpsFor667ExclBruneOfTotal = countForThreshold(nonBruneBondVector, totalScopedBondRune, 2 / 3);
  const bpsFor50ExclBruneOfTotal = countForThreshold(nonBruneBondVector, totalScopedBondRune, 0.5);
  const bpsFor33ExclBruneOfTotal = countForThreshold(nonBruneBondVector, totalScopedBondRune, 1 / 3);

  const activeConcentration = excludeBrune
    ? {
      ...concentrationNoBruneOfNonBrune,
      bpsFor33OfTotal: bpsFor33ExclBruneOfTotal,
      bpsFor50OfTotal: bpsFor50ExclBruneOfTotal,
      bpsFor667OfTotal: bpsFor667ExclBruneOfTotal
    }
    : {
      ...concentrationAll,
      bpsFor33OfTotal: concentrationAll.bpsFor33,
      bpsFor50OfTotal: concentrationAll.bpsFor50,
      bpsFor667OfTotal: concentrationAll.bpsFor667
    };

  // Cumulative concentration curve points (for ECharts comparison: All BPs vs Excl. bRUNE).
  const sampleNs = [1, 3, 5, 10, 17, 25, 35, 50, 75, 100, 150, 200, 350, fundedBps.length]
    .filter((k, idx, arr) => k > 0 && k <= fundedBps.length && arr.indexOf(k) === idx)
    .sort((a, b) => a - b);

  const prefixSum = (vec) => {
    const out = [0];
    for (let i = 0; i < vec.length; i += 1) out.push(out[i] + vec[i]);
    return out;
  };
  const allPrefix = prefixSum(allBondVector);
  const eoaPrefix = prefixSum(nonBruneBondVector);
  const concentrationCurve = sampleNs.map((k) => {
    const allPct = totalScopedBondRune > 0
      ? (allPrefix[Math.min(k, allBondVector.length)] / totalScopedBondRune) * 100
      : 0;
    const eoaPctOfTotal = totalScopedBondRune > 0
      ? (eoaPrefix[Math.min(k, nonBruneBondVector.length)] / totalScopedBondRune) * 100
      : 0;
    const eoaPctOfNonBrune = nonBruneTotalRune > 0
      ? (eoaPrefix[Math.min(k, nonBruneBondVector.length)] / nonBruneTotalRune) * 100
      : 0;
    return {
      topN: k,
      label: k === fundedBps.length ? `All ${k}` : `Top ${k}`,
      allPct,
      eoaPctOfTotal,
      eoaPctOfNonBrune
    };
  });

  // Wallet size tiers (with Commercial External W-Avg Fee -> "Fee Paradox").
  const tierSource = excludeBrune ? nonBruneBps : fundedBps;
  const tierDenom = excludeBrune ? nonBruneTotalRune : totalScopedBondRune;
  const walletSizeTiers = WALLET_SIZE_TIERS.map((tier) => {
    const members = tierSource.filter((bp) => bp.scopedBondRune >= tier.min && bp.scopedBondRune < tier.max);
    const totalRune = members.reduce((sum, bp) => sum + bp.scopedBondRune, 0);
    const avgNodes = members.length
      ? members.reduce((sum, bp) => sum + bp.scopedNodeCount, 0) / members.length
      : 0;
    const commBond = members.reduce((sum, bp) => sum + bp.commercialExtBondRune, 0);
    const commFeeNum = members.reduce(
      (sum, bp) => sum + (bp.commercialWAvgFeePct !== null ? bp.commercialExtBondRune * bp.commercialWAvgFeePct : 0),
      0
    );
    return {
      ...tier,
      bpCount: members.length,
      bpSharePct: safeDiv(members.length, tierSource.length) * 100,
      totalBondRune: totalRune,
      totalBondUsd: totalRune * runePriceUsd,
      bondSharePct: safeDiv(totalRune, tierDenom) * 100,
      avgNodesPerBp: avgNodes,
      commercialWAvgFeePct: commBond > 0 ? commFeeNum / commBond : null
    };
  });

  // Diversification across Nodes vs Unique Operators.
  const divBuckets = [
    { id: '1', label: '1', match: (c) => c === 1 },
    { id: '2', label: '2', match: (c) => c === 2 },
    { id: '3-5', label: '3 – 5', match: (c) => c >= 3 && c <= 5 },
    { id: '6+', label: '6+', match: (c) => c >= 6 }
  ];
  const diversification = divBuckets.map((bucket) => {
    const byNodes = fundedBps.filter((bp) => bucket.match(bp.scopedNodeCount));
    const byOps = fundedBps.filter((bp) => bucket.match(bp.uniqueOperatorCount));
    const nodesBond = byNodes.reduce((s, bp) => s + bp.scopedBondRune, 0);
    const opsBond = byOps.reduce((s, bp) => s + bp.scopedBondRune, 0);
    return {
      id: bucket.id,
      label: bucket.label,
      byNodesCount: byNodes.length,
      byNodesBpPct: safeDiv(byNodes.length, fundedBps.length) * 100,
      byNodesBondRune: nodesBond,
      byNodesBondPct: safeDiv(nodesBond, totalScopedBondRune) * 100,
      byOpsCount: byOps.length,
      byOpsBpPct: safeDiv(byOps.length, fundedBps.length) * 100,
      byOpsBondRune: opsBond,
      byOpsBondPct: safeDiv(opsBond, totalScopedBondRune) * 100
    };
  });

  // Per-node pool structure cohorts (on scoped nodes).
  const nodePoolCohorts = NODE_POOL_COHORTS.map((cohort) => {
    const nodes = scopedNodes.filter((n) => n.fundedCount >= cohort.min && n.fundedCount <= cohort.max);
    const totalRune = nodes.reduce((s, n) => s + n.totalBondRune, 0);
    const feeNum = nodes.reduce((s, n) => s + n.totalBondRune * n.feePct, 0);
    const avgTop1 = nodes.length
      ? nodes.reduce((s, n) => s + n.top1SharePct, 0) / nodes.length
      : 0;
    return {
      ...cohort,
      nodeCount: nodes.length,
      nodeSharePct: safeDiv(nodes.length, scopedNodes.length) * 100,
      totalBondRune: totalRune,
      totalBondUsd: totalRune * runePriceUsd,
      bondSharePct: safeDiv(totalRune, totalScopedBondRune) * 100,
      wAvgFeePct: safeDiv(feeNum, totalRune),
      avgTop1SharePct: avgTop1
    };
  });

  // Single-BP dominance / anchor fragility inside scoped nodes.
  const fragilityThresholds = [99, 90, 80, 50, 25].map((pct) => {
    const nodes = scopedNodes.filter((n) => n.top1SharePct >= pct);
    const totalRune = nodes.reduce((s, n) => s + n.totalBondRune, 0);
    return {
      thresholdPct: pct,
      label: `≥ ${pct}%`,
      nodeCount: nodes.length,
      nodeSharePct: safeDiv(nodes.length, scopedNodes.length) * 100,
      totalBondRune: totalRune,
      bondSharePct: safeDiv(totalRune, totalScopedBondRune) * 100
    };
  });

  // Fee tier breakdown on scoped nodes.
  const feeTiers = FEE_BUCKETS.map((bucket) => {
    const nodes = scopedNodes.filter((n) => bucket.match(n.feeBps));
    const totalRune = nodes.reduce((s, n) => s + n.totalBondRune, 0);
    let extBondRune = 0;
    let fundedPos = 0;
    const uniqueExt = new Set();
    for (const node of nodes) {
      fundedPos += node.fundedCount;
      for (const p of node.fundedProviders) {
        if (!p.isOwnOperator) {
          extBondRune += p.bondRune;
          uniqueExt.add(p.bondAddress);
        }
      }
    }
    return {
      id: bucket.id,
      label: bucket.label,
      shortLabel: bucket.shortLabel,
      nodeCount: nodes.length,
      totalBondRune: totalRune,
      bondSharePct: safeDiv(totalRune, totalScopedBondRune) * 100,
      externalBondRune: extBondRune,
      externalBondUsd: extBondRune * runePriceUsd,
      externalSharePct: safeDiv(extBondRune, allExtBondTotal) * 100,
      fundedPositions: fundedPos,
      uniqueExternalBps: uniqueExt.size
    };
  }).filter((tier) => tier.nodeCount > 0);

  // Exact Node-Majority Coalition (always computed on Active nodes — the consensus BFT set).
  const coalitionAll = solveNodeMajorityCoalition(activeNodes, { excludeBrune: false, bruneContract });
  const coalitionEoa = solveNodeMajorityCoalition(activeNodes, { excludeBrune: true, bruneContract });
  const coalitionExternal = solveNodeMajorityCoalition(activeNodes, { excludeBrune: false, excludeOwnOp: true, bruneContract });
  const activeCoalition = excludeBrune ? coalitionEoa : coalitionAll;

  // Liquid bonding (`rujira-brune`) spotlight.
  const bruneBp = fundedBps.find((bp) => bp.isBrune) || null;
  const bruneActivePos = (bruneBp?.positions || []).filter((p) => p.isActiveNode && p.bondRune > 0);
  const bruneStandbyPos = (bruneBp?.positions || []).filter((p) => !p.isActiveNode && p.bondRune > 0);
  const bruneZeroActive = (bruneBp?.positions || []).filter((p) => p.isActiveNode && p.bondRune === 0).length;
  const bruneZeroStandby = (bruneBp?.positions || []).filter((p) => !p.isActiveNode && p.bondRune === 0).length;
  const brunePerNodeBonds = bruneActivePos.map((p) => p.bondRune);
  const bruneHostShares = bruneActivePos.map((p) => p.nodeSharePct);
  const bruneActiveOps = new Set(bruneActivePos.map((p) => p.operatorAddress).filter(Boolean));
  const bruneActiveBondRune = brunePerNodeBonds.reduce((s, v) => s + v, 0);
  const bruneStandbyBondRune = bruneStandbyPos.reduce((s, p) => s + p.bondRune, 0);
  const bruneFeeNum = bruneActivePos.reduce((s, p) => s + p.bondRune * p.feePct, 0);
  const bruneSpotlight = {
    contract: bruneContract,
    rank: bruneBp?.rank ?? null,
    activeBondRune: bruneActiveBondRune,
    activeBondUsd: bruneActiveBondRune * runePriceUsd,
    activeSharePct: safeDiv(bruneActiveBondRune, activeNodes.reduce((s, n) => s + n.totalBondRune, 0)) * 100,
    standbyBondRune: bruneStandbyBondRune,
    standbyNodeCount: bruneStandbyPos.length,
    totalBondRune: bruneActiveBondRune + bruneStandbyBondRune,
    activeNodeCount: bruneActivePos.length,
    totalActiveNodes: activeNodes.length,
    uniqueOperatorCount: bruneActiveOps.size,
    totalActiveOperators: activeOperatorSet.size,
    whitelistedZeroActive: bruneZeroActive,
    whitelistedZeroStandby: bruneZeroStandby,
    minAllocRune: brunePerNodeBonds.length ? Math.min(...brunePerNodeBonds) : 0,
    medianAllocRune: medianOf(brunePerNodeBonds),
    meanAllocRune: brunePerNodeBonds.length ? bruneActiveBondRune / brunePerNodeBonds.length : 0,
    maxAllocRune: brunePerNodeBonds.length ? Math.max(...brunePerNodeBonds) : 0,
    medianHostSharePct: medianOf(bruneHostShares),
    maxHostSharePct: bruneHostShares.length ? Math.max(...bruneHostShares) : 0,
    wAvgFeePct: safeDiv(bruneFeeNum, bruneActiveBondRune)
  };

  // Auto-payout adoption summary.
  autoPayoutRecords.sort((a, b) => b.bondRune - a.bondRune);
  const autoPayoutUniqueBps = new Set(autoPayoutRecords.map((r) => r.bondAddress)).size;
  const autoPayoutBondRune = autoPayoutRecords.reduce((s, r) => s + r.bondRune, 0);
  const autoPayoutEffectiveWeightRune = autoPayoutRecords.reduce((s, r) => s + r.routedWeightRune, 0);
  const autoPayoutFullCount = autoPayoutRecords.filter((r) => r.isFullSweep).length;
  const autoPayoutPartialCount = autoPayoutRecords.length - autoPayoutFullCount;
  const targetStats = { self: { count: 0, bondRune: 0 }, address: { count: 0, bondRune: 0 }, thorname: { count: 0, bondRune: 0 } };
  const thornames = new Map();
  for (const r of autoPayoutRecords) {
    if (targetStats[r.targetType]) {
      targetStats[r.targetType].count += 1;
      targetStats[r.targetType].bondRune += r.bondRune;
    }
    if (r.targetType === 'thorname' && r.payoutTarget) {
      const existing = thornames.get(r.payoutTarget) || { name: r.payoutTarget, count: 0, bondRune: 0, maxBps: 0 };
      existing.count += 1;
      existing.bondRune += r.bondRune;
      existing.maxBps = Math.max(existing.maxBps, r.bps);
      thornames.set(r.payoutTarget, existing);
    }
  }
  const autoPayoutSummary = {
    positionCount: autoPayoutRecords.length,
    positionSharePct: safeDiv(autoPayoutRecords.length, totalFundedPositions) * 100,
    uniqueBpCount: autoPayoutUniqueBps,
    uniqueBpSharePct: safeDiv(autoPayoutUniqueBps, fundedBps.length) * 100,
    totalBondRune: autoPayoutBondRune,
    totalBondUsd: autoPayoutBondRune * runePriceUsd,
    bondSharePct: safeDiv(autoPayoutBondRune, totalScopedBondRune) * 100,
    effectiveWeightRune: autoPayoutEffectiveWeightRune,
    effectiveWeightPct: safeDiv(autoPayoutEffectiveWeightRune, totalScopedBondRune) * 100,
    fullSweepCount: autoPayoutFullCount,
    partialCount: autoPayoutPartialCount,
    targets: targetStats,
    thornames: [...thornames.values()].sort((a, b) => b.bondRune - a.bondRune),
    records: autoPayoutRecords
  };

  // Supply-side Operator Fleets (aggregated by node_operator_address).
  const activeBondTotalAll = activeNodes.reduce((s, n) => s + n.totalBondRune, 0);
  const operatorFleets = [...operatorNodesMap.entries()]
    .map(([opAddr, nodes]) => {
      const opActiveNodes = nodes.filter((n) => n.isActive);
      const opStandbyNodes = nodes.filter((n) => n.isStandby);
      const opScopedNodes = scope === 'all' ? nodes : opActiveNodes;
      const scopedBond = opScopedNodes.reduce((s, n) => s + n.totalBondRune, 0);
      const activeBond = opActiveNodes.reduce((s, n) => s + n.totalBondRune, 0);
      const standbyBond = opStandbyNodes.reduce((s, n) => s + n.totalBondRune, 0);
      const ownBond = opScopedNodes.reduce((s, n) => s + n.ownOpBondRune, 0);
      const feeNum = opScopedNodes.reduce((s, n) => s + n.totalBondRune * n.feePct, 0);
      const feeCutRune = opScopedNodes.reduce((s, n) => s + n.operatorFeeAwardRune, 0);
      const extBps = new Set();
      for (const n of opScopedNodes) {
        for (const p of n.fundedProviders) {
          if (!p.isOwnOperator) extBps.add(p.bondAddress);
        }
      }
      return {
        operatorAddress: opAddr,
        shortOperator: shortAddress(opAddr),
        midOperator: shortMiddleAddress(opAddr),
        activeNodeCount: opActiveNodes.length,
        standbyNodeCount: opStandbyNodes.length,
        totalNodeCount: nodes.length,
        scopedNodeCount: opScopedNodes.length,
        scopedBondRune: scopedBond,
        scopedBondUsd: scopedBond * runePriceUsd,
        activeBondRune: activeBond,
        standbyBondRune: standbyBond,
        sharePct: safeDiv(scopedBond, totalScopedBondRune) * 100,
        activeSharePct: safeDiv(activeBond, activeBondTotalAll) * 100,
        selfBondRune: ownBond,
        selfBondPct: safeDiv(ownBond, scopedBond) * 100,
        uniqueExtBps: extBps.size,
        wAvgFeePct: safeDiv(feeNum, scopedBond),
        accruedFeeCutRune: feeCutRune,
        accruedFeeCutUsd: feeCutRune * runePriceUsd,
        nodes: [...nodes].sort((a, b) => b.totalBondRune - a.totalBondRune)
      };
    })
    .filter((f) => f.scopedNodeCount > 0 && f.scopedBondRune > 0)
    .sort((a, b) => b.scopedBondRune - a.scopedBondRune)
    .map((f, idx) => ({ ...f, rank: idx + 1 }));

  const opBondVector = operatorFleets.map((f) => f.scopedBondRune);
  const opSlotVector = [...operatorFleets].map((f) => f.scopedNodeCount).sort((a, b) => b - a);
  const multiNodeOps = operatorFleets.filter((f) => f.scopedNodeCount >= 2);
  const multiNodeSlots = multiNodeOps.reduce((s, f) => s + f.scopedNodeCount, 0);

  const operatorSummary = {
    uniqueCount: operatorFleets.length,
    multiNodeOpCount: multiNodeOps.length,
    multiNodeSlotCount: multiNodeSlots,
    multiNodeSlotPct: safeDiv(multiNodeSlots, scopedNodes.length) * 100,
    opsFor33Bond: countForThreshold(opBondVector, totalScopedBondRune, 1 / 3),
    opsFor50Bond: countForThreshold(opBondVector, totalScopedBondRune, 0.5),
    opsFor667Bond: countForThreshold(opBondVector, totalScopedBondRune, 2 / 3),
    opsFor33Slots: countForThreshold(opSlotVector, scopedNodes.length, 1 / 3),
    opsFor50Slots: countForThreshold(opSlotVector, scopedNodes.length, 0.5),
    opsFor667Slots: countForThreshold(opSlotVector, scopedNodes.length, 2 / 3)
  };

  // Standby & Non-Active Queue Overlap.
  const nonActiveBps = [...bpMap.values()].filter((bp) => bp.standbyOtherBondRune > 0);
  const overlapBps = nonActiveBps.filter((bp) => bp.activeBondRune > 0);
  const standbyOnlyBps = nonActiveBps.filter((bp) => bp.activeBondRune <= 0);
  const nonActiveBondTotal = nonActiveBps.reduce((s, bp) => s + bp.standbyOtherBondRune, 0);
  const overlapNonActiveBond = overlapBps.reduce((s, bp) => s + bp.standbyOtherBondRune, 0);
  const standbyOnlyBond = standbyOnlyBps.reduce((s, bp) => s + bp.standbyOtherBondRune, 0);
  const readyStandbyBond = readyStandbyNodes.reduce((s, n) => s + n.totalBondRune, 0);

  const standbyOverlap = {
    nonActiveBondRune: nonActiveBondTotal,
    nonActiveBondUsd: nonActiveBondTotal * runePriceUsd,
    readyStandbyNodeCount: readyStandbyNodes.length,
    readyStandbyBondRune: readyStandbyBond,
    nonActiveBpCount: nonActiveBps.length,
    overlapBpCount: overlapBps.length,
    overlapBondRune: overlapNonActiveBond,
    overlapBondPct: safeDiv(overlapNonActiveBond, nonActiveBondTotal) * 100,
    standbyOnlyBpCount: standbyOnlyBps.length,
    standbyOnlyBondRune: standbyOnlyBond,
    standbyOnlyBondPct: safeDiv(standbyOnlyBond, nonActiveBondTotal) * 100
  };

  // Operator bond floor & current-churn award capture summary.
  const inferredFloorRune = directOpBondRune + realCrossOpBondRune + highFeeNonOpBondRune;
  const combinedDirectOpAwardRune = totalOpFeeAwardRune + totalOpOwnProRataAwardRune;
  const directOpBondPct = safeDiv(directOpBondRune, totalScopedBondRune) * 100;
  const directOpAwardPct = safeDiv(combinedDirectOpAwardRune, totalCurrentAwardRune) * 100;
  const lowSelfBondNodes = scopedNodes.filter((n) => n.ownOpSharePct < 1).length;
  const fullSelfBondNodes = scopedNodes.filter((n) => n.ownOpSharePct >= 99.99).length;

  const operatorLayers = {
    directOpRune: directOpBondRune,
    directOpUsd: directOpBondRune * runePriceUsd,
    directOpPct: directOpBondPct,
    realCrossOpRune: realCrossOpBondRune,
    directPlusCrossPct: safeDiv(directOpBondRune + realCrossOpBondRune, totalScopedBondRune) * 100,
    highFeeNonOpRune: highFeeNonOpBondRune,
    highFeeNodeCount: scopedNodes.filter((n) => n.isHighFee).length,
    inferredFloorRune,
    inferredFloorUsd: inferredFloorRune * runePriceUsd,
    inferredFloorPct: safeDiv(inferredFloorRune, totalScopedBondRune) * 100,
    falsePositiveCrossOpRune: falsePositiveCrossOpBondRune,
    falsePositiveCrossOpCount: falsePositiveCrossOpMap.size,
    lowSelfBondNodes,
    fullSelfBondNodes,
    medianNodeSelfBondPct: medianOf(scopedNodes.map((n) => n.ownOpSharePct))
  };

  const rewardSplit = {
    totalCurrentAwardRune,
    totalCurrentAwardUsd: totalCurrentAwardRune * runePriceUsd,
    operatorFeeCutRune: totalOpFeeAwardRune,
    operatorFeeCutUsd: totalOpFeeAwardRune * runePriceUsd,
    operatorFeeCutPct: safeDiv(totalOpFeeAwardRune, totalCurrentAwardRune) * 100,
    operatorOwnProRataRune: totalOpOwnProRataAwardRune,
    operatorOwnProRataUsd: totalOpOwnProRataAwardRune * runePriceUsd,
    operatorOwnProRataPct: safeDiv(totalOpOwnProRataAwardRune, totalCurrentAwardRune) * 100,
    combinedDirectOpRune: combinedDirectOpAwardRune,
    combinedDirectOpUsd: combinedDirectOpAwardRune * runePriceUsd,
    combinedDirectOpPct: directOpAwardPct,
    externalNetRune: totalExternalNetAwardRune,
    externalNetUsd: totalExternalNetAwardRune * runePriceUsd,
    externalNetPct: safeDiv(totalExternalNetAwardRune, totalCurrentAwardRune) * 100,
    revenueToCapitalRatio: directOpBondPct > 0 ? directOpAwardPct / directOpBondPct : null
  };

  const feeEconomics = {
    overallWAvgFeePct: safeDiv(allScopedFeeNumerator, totalScopedBondRune),
    allExternalWAvgFeePct: safeDiv(allExtFeeNumerator, allExtBondTotal),
    commercialExternalWAvgFeePct: safeDiv(commercialExtFeeNumerator, commercialExtBondTotal),
    commercialExternalBondRune: commercialExtBondTotal,
    tiers: feeTiers
  };

  const meanBondPerBp = fundedBps.length ? totalScopedBondRune / fundedBps.length : 0;
  const medianBondPerBp = medianOf(allBondVector);
  const fundedCountsPerNode = scopedNodes.map((n) => n.fundedCount);

  return {
    scope,
    excludeBrune,
    currentHeight,
    asOf: snapshot?.as_of || snapshot?.source_updated_at || null,
    stale: Boolean(snapshot?.stale),
    runePriceUsd,
    governance,
    summary: {
      nodeCount: scopedNodes.length,
      activeNodeCount: activeNodes.length,
      allBondedNodeCount: allNodes.length,
      totalBondRune: totalScopedBondRune,
      totalBondUsd: totalScopedBondRune * runePriceUsd,
      effectiveSecurityBondRune,
      effectiveSecurityBondUsd: effectiveSecurityBondRune * runePriceUsd,
      vaultsLiquidityRune,
      vaultsLiquidityUsd: vaultsLiquidityRune * runePriceUsd,
      fundedPositionCount: totalFundedPositions,
      whitelistedZeroCount: totalWhitelistedZeroPositions,
      uniqueFundedBpCount: fundedBps.length,
      uniqueWhitelistedBpCount: allWhitelistedCount,
      meanBondPerBp,
      medianBondPerBp,
      meanToMedianRatio: medianBondPerBp > 0 ? meanBondPerBp / medianBondPerBp : 0,
      medianBpsPerNode: medianOf(fundedCountsPerNode),
      meanBpsPerNode: scopedNodes.length ? totalFundedPositions / scopedNodes.length : 0,
      maxBpsOnNode: fundedCountsPerNode.length ? Math.max(...fundedCountsPerNode) : 0
    },
    statusGroups,
    operatorLayers,
    rewardSplit,
    concentration: activeConcentration,
    concentrationAll,
    concentrationNoBrune: {
      ...concentrationNoBruneOfNonBrune,
      bpsFor33OfTotal: bpsFor33ExclBruneOfTotal,
      bpsFor50OfTotal: bpsFor50ExclBruneOfTotal,
      bpsFor667OfTotal: bpsFor667ExclBruneOfTotal
    },
    concentrationCurve,
    coalition: activeCoalition,
    coalitions: {
      all: coalitionAll,
      eoa: coalitionEoa,
      external: coalitionExternal
    },
    walletSizeTiers,
    diversification,
    nodePoolCohorts,
    fragilityThresholds,
    feeEconomics,
    bruneSpotlight,
    autoPayoutSummary,
    operatorSummary,
    operatorFleets,
    standbyOverlap,
    providers: fundedBps
  };
}

export function filterBondProviders(providers = [], {
  quickFilter = 'all',
  tierId = '',
  search = ''
} = {}) {
  const q = String(search || '').trim().toLowerCase();
  const tier = tierId ? WALLET_SIZE_TIERS.find((t) => t.id === tierId) : null;

  return providers.filter((bp) => {
    if (tier && !(bp.scopedBondRune >= tier.min && bp.scopedBondRune < tier.max)) return false;

    if (quickFilter === 'whales' && !bp.isWhale) return false;
    if (quickFilter === 'direct-op' && !bp.isDirectOp) return false;
    if (quickFilter === 'high-fee' && !bp.isHighFee) return false;
    if (quickFilter === 'white-label' && !bp.isWhiteLabel) return false;
    if (quickFilter === 'multi-op' && bp.uniqueOperatorCount < 2) return false;
    if (quickFilter === 'auto-payout' && !bp.hasAutoPayout) return false;
    if (quickFilter === 'brune' && !bp.isBrune) return false;
    if (quickFilter === 'standby-overlap' && !bp.hasStandbyOverlap) return false;

    if (q) {
      const hay = [
        bp.address,
        bp.knownLabel,
        bp.roleTag,
        bp.roleLabel,
        ...bp.payoutTargets,
        ...bp.positions.map((p) => `${p.nodeAddress} ${p.operatorAddress}`)
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  });
}

export function sortBondProviders(providers = [], field = 'scopedBondRune', direction = 'desc') {
  const mult = direction === 'asc' ? 1 : -1;
  return [...providers].sort((a, b) => {
    let diff = 0;
    switch (field) {
      case 'address':
        diff = a.address.localeCompare(b.address);
        break;
      case 'scopedBondRune':
        diff = a.scopedBondRune - b.scopedBondRune;
        break;
      case 'standbyOtherBondRune':
        diff = a.standbyOtherBondRune - b.standbyOtherBondRune;
        break;
      case 'scopedNodeCount':
        diff = a.scopedNodeCount - b.scopedNodeCount;
        break;
      case 'uniqueOperatorCount':
        diff = a.uniqueOperatorCount - b.uniqueOperatorCount;
        break;
      case 'wAvgFeePct':
        diff = a.wAvgFeePct - b.wAvgFeePct;
        break;
      case 'estChurnAwardRune':
        diff = a.estChurnAwardRune - b.estChurnAwardRune;
        break;
      case 'autoPayoutBondRune':
        diff = a.autoPayoutBondRune - b.autoPayoutBondRune;
        break;
      default:
        diff = a.scopedBondRune - b.scopedBondRune;
    }
    if (diff !== 0) return diff * mult;
    return b.scopedBondRune - a.scopedBondRune || a.address.localeCompare(b.address);
  });
}

export function sortOperatorFleets(fleets = [], field = 'scopedBondRune', direction = 'desc') {
  const mult = direction === 'asc' ? 1 : -1;
  return [...fleets].sort((a, b) => {
    let diff = 0;
    switch (field) {
      case 'operatorAddress':
        diff = a.operatorAddress.localeCompare(b.operatorAddress);
        break;
      case 'activeNodeCount':
        diff = a.activeNodeCount - b.activeNodeCount;
        break;
      case 'standbyNodeCount':
        diff = a.standbyNodeCount - b.standbyNodeCount;
        break;
      case 'scopedBondRune':
        diff = a.scopedBondRune - b.scopedBondRune;
        break;
      case 'selfBondPct':
        diff = a.selfBondPct - b.selfBondPct;
        break;
      case 'uniqueExtBps':
        diff = a.uniqueExtBps - b.uniqueExtBps;
        break;
      case 'wAvgFeePct':
        diff = a.wAvgFeePct - b.wAvgFeePct;
        break;
      case 'accruedFeeCutRune':
        diff = a.accruedFeeCutRune - b.accruedFeeCutRune;
        break;
      default:
        diff = a.scopedBondRune - b.scopedBondRune;
    }
    if (diff !== 0) return diff * mult;
    return b.scopedBondRune - a.scopedBondRune || a.operatorAddress.localeCompare(b.operatorAddress);
  });
}
