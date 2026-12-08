/**
 * Swap volume between chains, grouped by the chain each side's asset lives on.
 * Trade-account (`BTC~BTC`), secured (`BTC-BTC`) and synthetic (`BTC/BTC`)
 * assets count as their underlying chain; native THORChain assets are `THOR`.
 */

const E8 = 100_000_000;
export const NATIVE_CHAIN = 'THOR';
export const OTHER_CHAIN = 'OTHER';

/** The chain an asset identifier belongs to, or '' when it cannot be read. */
export function swapAssetChain(asset) {
  const text = String(asset ?? '').trim();
  if (!text) return '';
  // App-layer denoms such as `x/ruji` are native THORChain bank tokens.
  if (/^x\//i.test(text)) return NATIVE_CHAIN;
  const match = /^([A-Za-z0-9]+)[.~\-/]/.exec(text);
  if (match) return match[1].toUpperCase();
  return /^(rune|tcy|ruji)$/i.test(text) ? NATIVE_CHAIN : '';
}

function runeFromE8(value) {
  try { return Number(BigInt(String(value ?? '0').split('.')[0] || '0')) / E8; } catch { return 0; }
}

/**
 * @param {Array<{ inputAsset: string, outputAsset: string, runeE8: string|number|bigint, swaps?: number }>} rows
 *   Volume already summed per asset pair.
 * @param {{ runePriceUsd?: number|null }} [options]
 */
export function buildChainFlows(rows = [], { runePriceUsd = null } = {}) {
  const price = Number.isFinite(runePriceUsd) && runePriceUsd > 0 ? runePriceUsd : null;
  const usd = (rune) => (price === null ? null : rune * price);
  const pairs = new Map();
  const unattributed = { rune: 0, swaps: 0 };

  for (const row of Array.isArray(rows) ? rows : []) {
    const rune = runeFromE8(row?.runeE8);
    const swaps = Math.max(0, Math.trunc(Number(row?.swaps) || 0));
    const from = swapAssetChain(row?.inputAsset);
    const to = swapAssetChain(row?.outputAsset);
    if (!from || !to) {
      unattributed.rune += rune;
      unattributed.swaps += swaps;
      continue;
    }
    const key = `${from}>${to}`;
    const pair = pairs.get(key) || { from, to, rune: 0, swaps: 0 };
    pair.rune += rune;
    pair.swaps += swaps;
    pairs.set(key, pair);
  }

  const totals = new Map();
  const chainTotal = (chain) => totals.get(chain)
    || totals.set(chain, { chain, outRune: 0, inRune: 0 }).get(chain);
  for (const pair of pairs.values()) {
    chainTotal(pair.from).outRune += pair.rune;
    chainTotal(pair.to).inRune += pair.rune;
  }

  const flows = [...pairs.values()]
    .filter((pair) => pair.rune > 0)
    .sort((a, b) => b.rune - a.rune || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    .map((pair) => ({ ...pair, usd: usd(pair.rune) }));
  const chains = [...totals.values()]
    .filter((chain) => chain.outRune > 0 || chain.inRune > 0)
    .sort((a, b) => (b.outRune + b.inRune) - (a.outRune + a.inRune) || a.chain.localeCompare(b.chain))
    .map((chain) => ({ ...chain, outUsd: usd(chain.outRune), inUsd: usd(chain.inRune) }));
  const totalRune = flows.reduce((sum, flow) => sum + flow.rune, 0);

  return {
    runePriceUsd: price,
    totalRune,
    totalUsd: usd(totalRune),
    swaps: flows.reduce((sum, flow) => sum + flow.swaps, 0),
    chains,
    flows,
    unattributed: { ...unattributed, usd: usd(unattributed.rune) }
  };
}

/**
 * Merge multiple chain-flow payloads (e.g. UTC daily rows across a week or month)
 * while preserving each slice's historical USD valuation.
 */
export function mergeChainFlowPayloads(payloads = []) {
  const list = (Array.isArray(payloads) ? payloads : []).filter(Boolean);
  if (!list.length) return buildChainFlows([]);
  const pairs = new Map();
  const unattributed = { rune: 0, swaps: 0, usd: 0 };
  let allUsdKnown = true;

  for (const payload of list) {
    const hasPayloadUsd = payload.totalUsd !== null && payload.totalUsd !== undefined && Number.isFinite(Number(payload.totalUsd));
    const hasPositiveVolume = (Number(payload.totalRune) || 0) > 0;
    if (hasPositiveVolume && !hasPayloadUsd) allUsdKnown = false;

    for (const flow of Array.isArray(payload.flows) ? payload.flows : []) {
      const rune = Number(flow?.rune) || 0;
      const swaps = Math.max(0, Math.trunc(Number(flow?.swaps) || 0));
      if (!flow?.from || !flow?.to || rune <= 0) continue;
      const key = `${flow.from}>${flow.to}`;
      const pair = pairs.get(key) || { from: flow.from, to: flow.to, rune: 0, swaps: 0, usd: 0 };
      pair.rune += rune;
      pair.swaps += swaps;
      if (flow.usd !== null && flow.usd !== undefined && Number.isFinite(Number(flow.usd))) {
        pair.usd += Number(flow.usd);
      } else {
        allUsdKnown = false;
      }
      pairs.set(key, pair);
    }

    const unattrRune = Number(payload.unattributed?.rune) || 0;
    const unattrSwaps = Math.max(0, Math.trunc(Number(payload.unattributed?.swaps) || 0));
    unattributed.rune += unattrRune;
    unattributed.swaps += unattrSwaps;
    if (unattrRune > 0) {
      if (payload.unattributed?.usd !== null && payload.unattributed?.usd !== undefined && Number.isFinite(Number(payload.unattributed.usd))) {
        unattributed.usd += Number(payload.unattributed.usd);
      } else {
        allUsdKnown = false;
      }
    }
  }

  const totals = new Map();
  const chainTotal = (chain) => totals.get(chain)
    || totals.set(chain, { chain, outRune: 0, inRune: 0, outUsd: 0, inUsd: 0 }).get(chain);
  for (const pair of pairs.values()) {
    const outChain = chainTotal(pair.from);
    outChain.outRune += pair.rune;
    outChain.outUsd += pair.usd;
    const inChain = chainTotal(pair.to);
    inChain.inRune += pair.rune;
    inChain.inUsd += pair.usd;
  }

  const flows = [...pairs.values()]
    .filter((pair) => pair.rune > 0)
    .sort((a, b) => b.rune - a.rune || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    .map((pair) => ({ from: pair.from, to: pair.to, rune: pair.rune, swaps: pair.swaps, usd: allUsdKnown ? pair.usd : null }));
  const chains = [...totals.values()]
    .filter((chain) => chain.outRune > 0 || chain.inRune > 0)
    .sort((a, b) => (b.outRune + b.inRune) - (a.outRune + a.inRune) || a.chain.localeCompare(b.chain))
    .map((chain) => ({
      chain: chain.chain,
      outRune: chain.outRune,
      inRune: chain.inRune,
      outUsd: allUsdKnown ? chain.outUsd : null,
      inUsd: allUsdKnown ? chain.inUsd : null
    }));

  const totalRune = flows.reduce((sum, flow) => sum + flow.rune, 0);
  const totalUsd = allUsdKnown ? flows.reduce((sum, flow) => sum + flow.usd, 0) : null;
  const runePriceUsd = allUsdKnown && totalRune > 0 && totalUsd !== null ? totalUsd / totalRune : null;

  return {
    runePriceUsd,
    totalRune,
    totalUsd,
    swaps: flows.reduce((sum, flow) => sum + flow.swaps, 0),
    chains,
    flows,
    unattributed: {
      rune: unattributed.rune,
      swaps: unattributed.swaps,
      usd: allUsdKnown ? unattributed.usd : null
    }
  };
}

/**
 * Folds chains whose combined in+out volume is under `minShare` of all volume
 * into one `OTHER` chain so the chart keeps a readable number of rows.
 */
export function foldSmallChains(data, { minShare = 0.01, maxChains = 10 } = {}) {
  const chains = data?.chains || [];
  const flows = data?.flows || [];
  const both = (data?.totalRune || 0) * 2;
  const keep = new Set(chains
    .filter((chain, index) => index < maxChains && both > 0 && (chain.outRune + chain.inRune) / both >= minShare)
    .map((chain) => chain.chain));
  if (keep.size === chains.length) return { ...data, folded: [] };

  const name = (chain) => (keep.has(chain) ? chain : OTHER_CHAIN);
  const price = data.runePriceUsd;
  const fallbackUsd = (rune) => (price === null || price === undefined ? null : rune * price);
  const pairs = new Map();
  for (const flow of flows) {
    const from = name(flow.from), to = name(flow.to), key = `${from}>${to}`;
    const pair = pairs.get(key) || { from, to, rune: 0, swaps: 0, usd: 0, hasUsd: true };
    pair.rune += flow.rune;
    pair.swaps += flow.swaps;
    if (flow.usd !== null && flow.usd !== undefined && Number.isFinite(Number(flow.usd))) {
      pair.usd += Number(flow.usd);
    } else {
      pair.hasUsd = false;
    }
    pairs.set(key, pair);
  }
  const other = { chain: OTHER_CHAIN, outRune: 0, inRune: 0, outUsd: 0, inUsd: 0, hasOutUsd: true, hasInUsd: true };
  const kept = [];
  for (const chain of chains) {
    if (keep.has(chain.chain)) kept.push(chain);
    else {
      other.outRune += chain.outRune;
      other.inRune += chain.inRune;
      if (chain.outUsd !== null && chain.outUsd !== undefined && Number.isFinite(Number(chain.outUsd))) other.outUsd += Number(chain.outUsd);
      else other.hasOutUsd = false;
      if (chain.inUsd !== null && chain.inUsd !== undefined && Number.isFinite(Number(chain.inUsd))) other.inUsd += Number(chain.inUsd);
      else other.hasInUsd = false;
    }
  }
  return {
    ...data,
    chains: [
      ...kept,
      {
        chain: OTHER_CHAIN,
        outRune: other.outRune,
        inRune: other.inRune,
        outUsd: other.hasOutUsd ? other.outUsd : fallbackUsd(other.outRune),
        inUsd: other.hasInUsd ? other.inUsd : fallbackUsd(other.inRune)
      }
    ],
    flows: [...pairs.values()]
      .sort((a, b) => b.rune - a.rune)
      .map((pair) => ({ from: pair.from, to: pair.to, rune: pair.rune, swaps: pair.swaps, usd: pair.hasUsd ? pair.usd : fallbackUsd(pair.rune) })),
    folded: chains.filter((chain) => !keep.has(chain.chain)).map((chain) => chain.chain)
  };
}
