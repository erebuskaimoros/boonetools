/**
 * Pure data model for the Network Status "In-flight" tab.
 *
 * Covers exactly three operational domains:
 * 1. Swaps & Orders (Market Streaming Swaps + Standing Limit Swaps, deduplicated)
 * 2. Outbound & Signing Pipeline (Immediate Outbound Queue, Scheduled Outbounds, TSS Blame)
 * 3. Active Halts, Pauses & Node-Pause Countdowns
 */

import {
  resolveAffiliateCodeMeta,
  splitAffiliateRoute
} from '../../../shared/affiliates/catalog.js';
import { isLikelyLimitSwapStreamingEntry } from '../../../shared/status/model.js';

const E8 = 1e8;
const DEFAULT_SECONDS_PER_BLOCK = 6;
const SWAP_MEMO_PREFIXES = new Set(['=', 's', 'swap', '=<', 'limswap']);

const NON_HALT_CONFIG_KEYS = new Set([
  'PAUSEONSLASHTHRESHOLD',
  'NODEPAUSECHAINBLOCKS',
  'PAUSECHURNONSIGNINGHALT'
]);

const NON_HALT_SUFFIX_RE = /(?:THRESHOLD|BLOCKS|PERIOD|INTERVAL|WINDOW|MAX|MIN)$/i;
const OPERATIONAL_HALT_KEY_RE = /^(?:HALT|SOLVENCYHALT|PAUSELP|PAUSELOANS$|STREAMINGSWAPPAUSE$|RUNEPOOLHALT|TCY.*HALT|RAGNAROK-|NODEPAUSECHAIN)/i;

const MEMO_TYPES = new Set(['OUT', 'REFUND', 'MIGRATE', 'CONSOLIDATE', 'RAGNAROK']);

/**
 * @param {unknown} value
 * @returns {number}
 */
function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * @param {unknown} value
 * @param {number} [len]
 * @returns {string}
 */
export function shortSuffix(value, len = 4) {
  const text = String(value || '').trim();
  if (!text) return '-';
  if (text.length <= len) return text;
  return `.${text.slice(-len)}`;
}

/**
 * Parse any THORChain asset notation (L1 `.`, Trade `~`, Synth `/`, Secured `-`).
 * Strips EVM/TRON contract addresses from display labels while preserving the exact poolKey.
 *
 * @param {unknown} rawAsset
 * @returns {{
 *   raw: string,
 *   chain: string,
 *   ticker: string,
 *   rest: string,
 *   kind: 'L1' | 'TRADE' | 'SECURED' | 'SYNTH' | 'UNKNOWN',
 *   poolKey: string,
 *   label: string
 * }}
 */
export function parseInFlightAsset(rawAsset) {
  const raw = String(rawAsset || '').trim();
  if (!raw) {
    return {
      raw: '',
      chain: 'UNKNOWN',
      ticker: 'UNKNOWN',
      rest: '',
      kind: 'UNKNOWN',
      poolKey: '',
      label: 'UNKNOWN'
    };
  }

  const upper = raw.toUpperCase();
  let chain = '';
  let rest = '';
  /** @type {'L1' | 'TRADE' | 'SECURED' | 'SYNTH' | 'UNKNOWN'} */
  let kind = 'UNKNOWN';

  const dotIdx = upper.indexOf('.');
  const tildeIdx = upper.indexOf('~');
  const slashIdx = upper.indexOf('/');
  const dashIdx = upper.indexOf('-');

  if (dotIdx > 0) {
    chain = upper.slice(0, dotIdx);
    rest = upper.slice(dotIdx + 1);
    kind = 'L1';
  } else if (tildeIdx > 0) {
    chain = upper.slice(0, tildeIdx);
    rest = upper.slice(tildeIdx + 1);
    kind = 'TRADE';
  } else if (slashIdx > 0) {
    chain = upper.slice(0, slashIdx);
    rest = upper.slice(slashIdx + 1);
    kind = 'SYNTH';
  } else if (dashIdx > 0) {
    chain = upper.slice(0, dashIdx);
    rest = upper.slice(dashIdx + 1);
    kind = 'SECURED';
  } else {
    return {
      raw,
      chain: upper,
      ticker: upper,
      rest: upper,
      kind: 'UNKNOWN',
      poolKey: upper,
      label: upper
    };
  }

  const contractSplit = rest.indexOf('-');
  const ticker = contractSplit > 0 ? rest.slice(0, contractSplit) : rest;
  const poolKey = `${chain}.${rest}`;

  let label;
  if (chain === 'THOR' && ticker === 'RUNE') {
    label = 'RUNE';
  } else if (chain === ticker) {
    label = ticker;
  } else {
    label = `${chain}.${ticker}`;
  }

  return { raw, chain, ticker, rest, kind, poolKey, label };
}

/**
 * Build a USD unit-price map from THORNode pools + network payloads.
 *
 * @param {Array<any>} [pools]
 * @param {any} [network]
 * @returns {Map<string, number>}
 */
export function buildAssetUsdPriceMap(pools = [], network = null) {
  const map = new Map();
  const runePrice = num(network?.rune_price_in_tor) / E8;
  if (runePrice > 0) {
    map.set('THOR.RUNE', runePrice);
  }

  if (Array.isArray(pools)) {
    for (const pool of pools) {
      const key = String(pool?.asset || '').trim().toUpperCase();
      const price = num(pool?.asset_tor_price) / E8;
      if (key && price > 0) {
        map.set(key, price);
      }
    }
  }

  return map;
}

/**
 * Price an E8 base-unit asset amount into USD using the pool price map.
 *
 * @param {unknown} rawAsset
 * @param {unknown} amountE8
 * @param {Map<string, number>} priceMap
 * @returns {number | null}
 */
export function priceAssetAmountUsd(rawAsset, amountE8, priceMap) {
  if (!priceMap || priceMap.size === 0) return null;
  const parsed = parseInFlightAsset(rawAsset);
  const price = priceMap.get(parsed.poolKey) ?? priceMap.get(parsed.raw.toUpperCase()) ?? null;
  if (price === null || !Number.isFinite(price) || price <= 0) return null;
  const units = num(amountE8) / E8;
  if (!Number.isFinite(units) || units < 0) return null;
  return units * price;
}

/**
 * Classify a THORChain outbound memo prefix.
 *
 * @param {unknown} memo
 * @returns {'OUT' | 'REFUND' | 'MIGRATE' | 'CONSOLIDATE' | 'RAGNAROK' | 'OTHER'}
 */
export function classifyOutboundMemo(memo) {
  const text = String(memo || '').trim().toUpperCase();
  const prefix = text.split(':')[0] || '';
  if (MEMO_TYPES.has(prefix)) {
    return /** @type {'OUT' | 'REFUND' | 'MIGRATE' | 'CONSOLIDATE' | 'RAGNAROK'} */ (prefix);
  }
  return 'OTHER';
}

/**
 * Extracts normalized slash-separated affiliate route from a THORChain swap or
 * limit-swap memo (5th colon field, e.g. `=:BTC.BTC:bc1...:0:-_/t1:10/50` -> `'-_/t1'`).
 *
 * @param {unknown} memo
 * @returns {string}
 */
export function extractSwapMemoAffiliateRoute(memo) {
  const trimmed = String(memo ?? '').trim();
  if (!trimmed) return '';
  const parts = trimmed.split(':');
  const prefix = String(parts[0] || '').trim().toLowerCase();
  if (!SWAP_MEMO_PREFIXES.has(prefix)) return '';
  const field = String(parts[4] || '').trim();
  if (!field) return '';
  return splitAffiliateRoute(field).join('/');
}

/**
 * Resolves a canonical affiliate route string (`-_/t1`, `mcp`, etc.) into
 * display-ready affiliate brand entries deduplicated by brandId while
 * preserving every matching affiliate code on each entry (`codes`).
 *
 * @param {string} routeKey
 */
export function resolveInFlightAffiliates(routeKey) {
  const codes = splitAffiliateRoute(routeKey);
  if (codes.length === 0) return [];
  /** @type {Array<{ code: string, codes: string[], brandId: string, name: string, logo: string, color: string, known: boolean }>} */
  const entries = [];
  /** @type {Map<string, { code: string, codes: string[], brandId: string, name: string, logo: string, color: string, known: boolean }>} */
  const byBrand = new Map();
  for (const code of codes) {
    const meta = resolveAffiliateCodeMeta(code);
    if (!meta) continue;
    const existing = byBrand.get(meta.brandId);
    if (existing) {
      if (!existing.codes.includes(meta.code)) {
        existing.codes.push(meta.code);
      }
      continue;
    }
    const entry = { ...meta, codes: [meta.code] };
    byBrand.set(meta.brandId, entry);
    entries.push(entry);
  }
  return entries;
}

/**
 * Builds tooltip metadata displaying every affiliate code on a swap (including
 * multiple codes that map to the same brand and full raw `thor1...` codes).
 *
 * @param {Array<{ code?: string, codes?: string[], name?: string, known?: boolean }> | null | undefined} affiliates
 * @param {string} [affiliateRoute]
 * @returns {{
 *   codes: string[],
 *   route: string,
 *   details: Array<{ name: string, codes: string[], known: boolean }>,
 *   text: string
 * }}
 */
export function buildInFlightAffiliateTooltip(affiliates, affiliateRoute = '') {
  const list = Array.isArray(affiliates) ? affiliates : [];
  /** @type {string[]} */
  const codes = [];
  const seenCodes = new Set();
  const pushCode = (raw) => {
    const code = String(raw || '').trim();
    if (!code || seenCodes.has(code)) return;
    seenCodes.add(code);
    codes.push(code);
  };

  for (const code of splitAffiliateRoute(affiliateRoute)) {
    pushCode(code);
  }

  /** @type {Array<{ name: string, codes: string[], known: boolean }>} */
  const details = [];
  for (const aff of list) {
    const affCodes = Array.isArray(aff?.codes) && aff.codes.length > 0
      ? aff.codes.map((c) => String(c || '').trim()).filter(Boolean)
      : (aff?.code ? [String(aff.code).trim()] : []);
    for (const c of affCodes) pushCode(c);
    const known = Boolean(aff?.known);
    const name = known
      ? String(aff?.name || affCodes[0] || '').trim()
      : (affCodes[0] || String(aff?.name || '').trim());
    if (name || affCodes.length > 0) {
      details.push({
        name,
        codes: affCodes.length > 0 ? affCodes : (name ? [name] : []),
        known
      });
    }
  }

  if (codes.length === 0) {
    return { codes: [], route: '', details: [], text: '' };
  }

  const route = codes.join(' / ');
  const detailText = details
    .map((d) => (d.known ? `${d.name} (${d.codes.join(', ')})` : d.codes.join(', ')))
    .join(' + ');
  const prefix = codes.length > 1 ? 'Affiliate codes' : 'Affiliate code';
  const hasKnown = details.some((d) => d.known);
  const text = hasKnown && detailText
    ? `${prefix}: ${route} — ${detailText}`
    : `${prefix}: ${route}`;

  return { codes, route, details, text };
}

/**
 * Check if a height-based Mimir (HALT* / SOLVENCYHALT* / PAUSELP*) is currently active.
 *
 * @param {number} value
 * @param {number} currentHeight
 * @returns {boolean}
 */
function isHaltMimirActive(value, currentHeight) {
  if (value <= 0) return false;
  if (value === 1) return true;
  if (currentHeight <= 0) return true;
  return value <= currentHeight;
}

/**
 * Format a concise human-readable label for a Mimir halt/pause key while preserving
 * the raw Mimir key for hover tooltips.
 *
 * @param {string} key
 * @returns {{ label: string, category: 'global' | 'chains' | 'lpDeposits' | 'contracts', chain: string | null }}
 */
function describeHaltMimir(key) {
  const upper = key.toUpperCase();

  if (upper.startsWith('NODEPAUSECHAIN')) {
    const suffix = upper.slice('NODEPAUSECHAIN'.length);
    if (!suffix || suffix === 'GLOBAL') {
      return { label: 'Global Node Pause', category: 'global', chain: null };
    }
    return { label: `${suffix} Node Pause`, category: 'chains', chain: suffix };
  }

  if (upper.startsWith('PAUSELPDEPOSIT-')) {
    const rest = upper.slice('PAUSELPDEPOSIT-'.length);
    const parts = rest.split('-').filter(Boolean);
    const chain = parts[0] || null;
    const ticker = parts[1] || '';
    const label = chain && ticker ? `${chain}.${ticker} LP Deposit` : rest;
    return { label, category: 'lpDeposits', chain };
  }

  if (upper.startsWith('HALTWASMCONTRACT-')) {
    const suffix = upper.slice('HALTWASMCONTRACT-'.length);
    return { label: `Wasm Contract · ${suffix}`, category: 'contracts', chain: 'THOR' };
  }

  if (upper.startsWith('HALTWASMCS-')) {
    const hash = upper.slice('HALTWASMCS-'.length);
    const shortHash = hash.length > 12 ? `${hash.slice(0, 6)}…${hash.slice(-4)}` : hash;
    return { label: `Wasm Checksum · ${shortHash}`, category: 'contracts', chain: 'THOR' };
  }

  if (upper.startsWith('RAGNAROK-')) {
    const rest = upper.slice('RAGNAROK-'.length);
    const parts = rest.split('-').filter(Boolean);
    const chain = parts[0] || null;
    const ticker = parts[1] || '';
    const label = chain && ticker ? `Ragnarok ${chain}.${ticker}` : `Ragnarok ${rest}`;
    return { label, category: 'chains', chain };
  }

  let match;
  if ((match = upper.match(/^HALTSIGNING([A-Z0-9]+)$/))) {
    return { label: `${match[1]} Signing Halted`, category: 'chains', chain: match[1] };
  }
  if ((match = upper.match(/^HALT([A-Z0-9]+)TRADING$/))) {
    return { label: `${match[1]} Trading Halted`, category: 'chains', chain: match[1] };
  }
  if ((match = upper.match(/^HALT([A-Z0-9]+)CHAIN$/))) {
    return { label: `${match[1]} Chain Halted`, category: 'chains', chain: match[1] };
  }
  if ((match = upper.match(/^SOLVENCYHALT([A-Z0-9]+)CHAIN$/))) {
    return { label: `${match[1]} Solvency Halt`, category: 'chains', chain: match[1] };
  }
  if ((match = upper.match(/^HALTTRADEWITHDRAW-([A-Z0-9]+)$/))) {
    return { label: `${match[1]} Trade Withdraw Halted`, category: 'chains', chain: match[1] };
  }
  if ((match = upper.match(/^HALTSECUREDWITHDRAW-([A-Z0-9]+)$/))) {
    return { label: `${match[1]} Secured Withdraw Halted`, category: 'chains', chain: match[1] };
  }
  if ((match = upper.match(/^HALTTRADEDEPOSIT-([A-Z0-9]+)$/))) {
    return { label: `${match[1]} Trade Deposit Halted`, category: 'chains', chain: match[1] };
  }
  if ((match = upper.match(/^HALTSECUREDDEPOSIT-([A-Z0-9]+)$/))) {
    return { label: `${match[1]} Secured Deposit Halted`, category: 'chains', chain: match[1] };
  }
  if ((match = upper.match(/^PAUSELP([A-Z0-9]+)$/))) {
    return { label: `${match[1]} LP Actions Paused`, category: 'chains', chain: match[1] };
  }

  if (upper === 'HALTCHURNING') return { label: 'Validator Churning Halted', category: 'global', chain: null };
  if (upper === 'HALTTRADING') return { label: 'Global Trading Halted', category: 'global', chain: null };
  if (upper === 'HALTSIGNING') return { label: 'Global Outbound Signing Halted', category: 'global', chain: null };
  if (upper === 'HALTCHAINGLOBAL') return { label: 'All Chains Halted', category: 'global', chain: null };
  if (upper === 'HALTTHORCHAIN') return { label: 'THORChain Halted', category: 'global', chain: null };
  if (upper === 'PAUSELP') return { label: 'Global LP Actions Paused', category: 'global', chain: null };
  if (upper === 'PAUSELOANS') return { label: 'Loans Paused', category: 'global', chain: null };
  if (upper === 'STREAMINGSWAPPAUSE') return { label: 'Streaming Swaps Paused', category: 'global', chain: null };

  return { label: upper, category: 'global', chain: null };
}

/**
 * Derive halted signing and trading chains plus categorized active halts/pauses
 * and node-pause countdowns.
 *
 * @param {Record<string, any> | null | undefined} mimir
 * @param {Array<any> | null | undefined} inboundAddresses
 * @param {number} currentHeight
 * @param {number} secondsPerBlock
 */
export function buildHaltsModel(mimir = {}, inboundAddresses = [], currentHeight = 0, secondsPerBlock = DEFAULT_SECONDS_PER_BLOCK) {
  const entries = mimir && typeof mimir === 'object' ? Object.entries(mimir) : [];
  const mimirUpper = new Map(entries.map(([k, v]) => [String(k).toUpperCase(), num(v)]));

  const activeItems = [];
  const scheduledItems = [];
  const nodePauseCountdowns = [];
  const expiredNodePauses = [];

  for (const [rawKey, rawValue] of entries) {
    const key = String(rawKey || '').trim().toUpperCase();
    const value = num(rawValue);
    if (!key || value <= 0) continue;
    if (NON_HALT_CONFIG_KEYS.has(key)) continue;
    if (NON_HALT_SUFFIX_RE.test(key)) continue;
    if (!OPERATIONAL_HALT_KEY_RE.test(key)) continue;

    const info = describeHaltMimir(key);

    if (key.startsWith('NODEPAUSECHAIN')) {
      if (currentHeight > 0 && value >= currentHeight) {
        const remainingBlocks = value - currentHeight;
        const item = {
          key,
          value,
          label: info.label,
          category: info.category,
          chain: info.chain,
          status: 'countdown',
          targetHeight: value,
          remainingBlocks,
          remainingSeconds: remainingBlocks * secondsPerBlock,
          sinceHeight: null,
          elapsedBlocks: null,
          source: 'mimir'
        };
        nodePauseCountdowns.push(item);
        activeItems.push(item);
      } else if (currentHeight > 0 && value < currentHeight) {
        const expiredBlocksAgo = currentHeight - value;
        expiredNodePauses.push({
          key,
          value,
          label: info.label,
          expiredHeight: value,
          expiredBlocksAgo,
          expiredSecondsAgo: expiredBlocksAgo * secondsPerBlock
        });
      }
      continue;
    }

    if (value === 1 || (currentHeight > 0 && value <= currentHeight) || currentHeight <= 0) {
      const sinceHeight = value > 1 ? value : null;
      const elapsedBlocks = sinceHeight !== null && currentHeight > 0
        ? Math.max(0, currentHeight - sinceHeight)
        : null;
      activeItems.push({
        key,
        value,
        label: info.label,
        category: info.category,
        chain: info.chain,
        status: 'active',
        targetHeight: null,
        remainingBlocks: null,
        remainingSeconds: null,
        sinceHeight,
        elapsedBlocks,
        source: 'mimir'
      });
    } else {
      const remainingBlocks = value - currentHeight;
      scheduledItems.push({
        key,
        value,
        label: info.label,
        category: info.category,
        chain: info.chain,
        status: 'scheduled',
        targetHeight: value,
        remainingBlocks,
        remainingSeconds: remainingBlocks * secondsPerBlock,
        sinceHeight: null,
        elapsedBlocks: null,
        source: 'mimir'
      });
    }
  }

  // Derive signing & trading halted chain sets consistently with shared/status/model.js
  const globalChainHalt = isHaltMimirActive(mimirUpper.get('HALTCHAINGLOBAL') || 0, currentHeight);
  const globalTradingHalt = globalChainHalt || isHaltMimirActive(mimirUpper.get('HALTTRADING') || 0, currentHeight);
  const globalSigningHalt = globalChainHalt || isHaltMimirActive(mimirUpper.get('HALTSIGNING') || 0, currentHeight);
  const globalNodePauseActive = nodePauseCountdowns.some((item) => item.key === 'NODEPAUSECHAINGLOBAL');

  const signingHaltedChains = new Set();
  const tradingHaltedChains = new Set();

  if (globalTradingHalt || globalNodePauseActive) {
    tradingHaltedChains.add('*');
  }
  if (globalSigningHalt || globalNodePauseActive) {
    signingHaltedChains.add('*');
  }

  for (const item of activeItems) {
    if (!item.chain) continue;
    if (
      item.key === `HALTSIGNING${item.chain}` ||
      item.key === `HALT${item.chain}CHAIN` ||
      item.key === `SOLVENCYHALT${item.chain}CHAIN` ||
      item.key === `NODEPAUSECHAIN${item.chain}`
    ) {
      signingHaltedChains.add(item.chain);
    }
    if (
      item.key === `HALT${item.chain}TRADING` ||
      item.key === `HALT${item.chain}CHAIN` ||
      item.key === `SOLVENCYHALT${item.chain}CHAIN` ||
      item.key === `NODEPAUSECHAIN${item.chain}`
    ) {
      tradingHaltedChains.add(item.chain);
    }
  }

  const activeKeySet = new Set(activeItems.map((item) => item.key));

  if (Array.isArray(inboundAddresses)) {
    for (const inbound of inboundAddresses) {
      const chain = String(inbound?.chain || '').trim().toUpperCase();
      if (!chain) continue;
      if (inbound?.halted || inbound?.global_trading_paused || inbound?.chain_trading_paused) {
        tradingHaltedChains.add(chain);
        if (
          inbound?.chain_trading_paused &&
          !activeKeySet.has(`HALT${chain}TRADING`) &&
          !activeKeySet.has(`HALT${chain}CHAIN`) &&
          !activeKeySet.has(`SOLVENCYHALT${chain}CHAIN`) &&
          !globalTradingHalt &&
          !globalNodePauseActive
        ) {
          activeItems.push({
            key: `INBOUND:${chain}:TRADING`,
            value: 1,
            label: `${chain} Trading Paused`,
            category: 'chains',
            chain,
            status: 'active',
            targetHeight: null,
            remainingBlocks: null,
            remainingSeconds: null,
            sinceHeight: null,
            elapsedBlocks: null,
            source: 'inbound'
          });
        }
      }
      // Note: THORNode's `/thorchain/inbound_addresses` sets `halted` to
      // `global_trading_paused || chain_trading_paused` (not signing halts).
      // `signingHaltedChains` is derived strictly from Mimir above to match
      // `shared/status/model.js` and Bifrost's signing halt checks.
    }
  }

  const allFlags = [...activeItems, ...scheduledItems];
  const sortFlags = (a, b) => {
    const rank = (item) => (item.status === 'countdown' ? 0 : item.status === 'scheduled' ? 1 : 2);
    return rank(a) - rank(b) || a.label.localeCompare(b.label) || a.key.localeCompare(b.key);
  };

  const groups = {
    global: allFlags.filter((item) => item.category === 'global').sort(sortFlags),
    chains: allFlags.filter((item) => item.category === 'chains').sort(sortFlags),
    lpDeposits: allFlags.filter((item) => item.category === 'lpDeposits').sort(sortFlags),
    contracts: allFlags.filter((item) => item.category === 'contracts').sort(sortFlags)
  };

  return {
    activeCount: activeItems.length,
    scheduledCount: scheduledItems.length,
    totalCount: allFlags.length,
    nodePauseCountdowns: nodePauseCountdowns.sort((a, b) => a.remainingBlocks - b.remainingBlocks),
    scheduledCountdowns: scheduledItems.sort((a, b) => a.remainingBlocks - b.remainingBlocks),
    expiredNodePauses: expiredNodePauses.sort((a, b) => a.expiredBlocksAgo - b.expiredBlocksAgo),
    groups,
    signingHaltedChains,
    tradingHaltedChains
  };
}

/**
 * @param {string} chain
 * @param {Set<string>} haltedSet
 * @returns {boolean}
 */
function isChainInSet(chain, haltedSet) {
  if (!haltedSet || haltedSet.size === 0) return false;
  if (haltedSet.has('*')) return true;
  return Boolean(chain) && haltedSet.has(chain.toUpperCase());
}

function extractMaxStreamingSwapHeight(streamingSwaps) {
  let maxHeight = 0;
  for (const swap of Array.isArray(streamingSwaps) ? streamingSwaps : []) {
    const initialHeight = Math.max(0, Math.floor(num(swap?.initial_height)));
    const lastHeight = Math.max(0, Math.floor(num(swap?.last_height)));
    if (initialHeight > maxHeight) maxHeight = initialHeight;
    if (lastHeight > maxHeight) maxHeight = lastHeight;
  }
  return maxHeight;
}

/**
 * Fallback 1-block carry-over for environments where the upstream payload does
 * not yet supply `raw.completedStreamingSwaps` (e.g. direct THORNode fallback).
 *
 * @param {{ height: number, raw: Record<string, any> | null, completedStreamingSwaps: Array<any> }} prevState
 * @param {Record<string, any> | null | undefined} nextRaw
 * @param {number} nextHeight
 * @returns {{ height: number, raw: Record<string, any> | null, completedStreamingSwaps: Array<any> }}
 */
export function advanceCompletedStreamingFallbackState(prevState, nextRaw, nextHeight) {
  if (!nextRaw || typeof nextRaw !== 'object') {
    return { height: 0, raw: null, completedStreamingSwaps: [] };
  }
  const height = Math.max(
    0,
    Math.floor(num(nextHeight)),
    extractMaxStreamingSwapHeight(nextRaw.streamingSwaps)
  );
  if (nextRaw === prevState?.raw) {
    return prevState;
  }
  if (Array.isArray(nextRaw.completedStreamingSwaps)) {
    return {
      height,
      raw: nextRaw,
      completedStreamingSwaps: nextRaw.completedStreamingSwaps
    };
  }

  const prevHeight = Math.max(0, Math.floor(num(prevState?.height)));
  if (height > 0 && prevHeight > 0 && height === prevHeight) {
    return {
      height,
      raw: nextRaw,
      completedStreamingSwaps: Array.isArray(prevState?.completedStreamingSwaps)
        ? prevState.completedStreamingSwaps
        : []
    };
  }

  const nextStreaming = Array.isArray(nextRaw.streamingSwaps) ? nextRaw.streamingSwaps : [];
  const nextLimitList = Array.isArray(nextRaw.limitSwaps?.limit_swaps)
    ? nextRaw.limitSwaps.limit_swaps
    : Array.isArray(nextRaw.limitSwaps)
      ? nextRaw.limitSwaps
      : [];
  const nextStreamingIds = new Set(
    nextStreaming.map((swap) => String(swap?.tx_id || '').trim().toUpperCase()).filter(Boolean)
  );
  const nextLimitIds = new Set(
    nextLimitList
      .map((entry) => String(entry?.swap?.tx?.id || entry?.tx_id || '').trim().toUpperCase())
      .filter(Boolean)
  );

  const completed = [];
  if (height > 0 && prevHeight > 0 && height === prevHeight + 1 && prevState?.raw) {
    const prevStreaming = Array.isArray(prevState.raw.streamingSwaps) ? prevState.raw.streamingSwaps : [];
    const prevLimitList = Array.isArray(prevState.raw.limitSwaps?.limit_swaps)
      ? prevState.raw.limitSwaps.limit_swaps
      : Array.isArray(prevState.raw.limitSwaps)
        ? prevState.raw.limitSwaps
        : [];
    const prevLimitIds = new Set(
      prevLimitList
        .map((entry) => String(entry?.swap?.tx?.id || entry?.tx_id || '').trim().toUpperCase())
        .filter(Boolean)
    );

    for (const prevSwap of prevStreaming) {
      const txId = String(prevSwap?.tx_id || '').trim().toUpperCase();
      if (
        !txId
        || nextStreamingIds.has(txId)
        || nextLimitIds.has(txId)
        || prevLimitIds.has(txId)
        || isLikelyLimitSwapStreamingEntry(prevSwap, nextRaw.mimir || prevState.raw.mimir)
      ) {
        continue;
      }
      const quantity = Math.max(0, Math.floor(num(prevSwap?.quantity)));
      if (quantity <= 1) continue;
      const count = Math.max(Math.floor(num(prevSwap?.count)), quantity);
      const prevInitialHeight = Math.max(0, Math.floor(num(prevSwap?.initial_height)));
      completed.push({
        ...prevSwap,
        tx_id: txId,
        quantity,
        count,
        initial_height: prevInitialHeight > 0 ? prevInitialHeight : prevHeight,
        last_height: height,
        completed_height: height
      });
    }
  }

  return {
    height,
    raw: nextRaw,
    completedStreamingSwaps: completed
  };
}

/**
 * Only show completed streaming swaps that lasted for more than one block
 * (exclude rapid swaps that started and completed all sub-swaps in a single block).
 */
export function isMultiBlockCompletedStreamingSwap(swap, { completedHeight = 0, rapidSwapMax = 1 } = {}) {
  if (!swap || typeof swap !== 'object') return false;
  if (swap.single_block === true) return false;

  const quantity = Math.max(0, Math.floor(num(swap.quantity)));
  if (quantity <= 1) return false;

  const rawCount = Math.max(0, Math.floor(num(swap.count)));
  const count = rawCount > 0 ? rawCount : quantity;
  const resolvedCompletedHeight = Math.max(
    0,
    Math.floor(num(completedHeight || swap.completed_height || swap.last_height))
  );
  const initialHeight = Math.max(0, Math.floor(num(swap.initial_height)));

  if (initialHeight > 0 && resolvedCompletedHeight > 0) {
    return initialHeight < resolvedCompletedHeight;
  }
  if (swap.started_in_block === true) return false;
  if (swap.multi_block === true) return true;

  const interval = swap.interval === undefined || swap.interval === null
    ? 0
    : Math.max(0, Math.floor(num(swap.interval)));
  if (interval > 0 && count > 1) return true;

  const failedSwaps = Array.isArray(swap.failed_swaps) ? swap.failed_swaps : [];
  if (failedSwaps.length >= 2 || failedSwaps.some((idx) => Number(idx) > 0)) {
    return true;
  }

  const maxPerBlock = Math.max(1, Math.floor(num(rapidSwapMax)) || 1);
  if (interval === 0 && count > maxPerBlock) {
    return true;
  }

  return false;
}

/**
 * Build the complete In-flight dashboard model from raw THORNode payloads.
 *
 * @param {{
 *   streamingSwaps?: Array<any> | null,
 *   completedStreamingSwaps?: Array<any> | null,
 *   queueSwaps?: Array<any> | null,
 *   limitSummary?: any,
 *   limitSwaps?: any,
 *   outboundQueue?: Array<any> | null,
 *   scheduledOutbounds?: Array<any> | null,
 *   queueSummary?: any,
 *   blameNodes?: Array<any> | null,
 *   tradeUnits?: Array<any> | null,
 *   swapFeeRuneE8ByTx?: Record<string, string> | null,
 *   swapAffiliateByTx?: Record<string, string> | null,
 *   mimir?: Record<string, any> | null,
 *   inboundAddresses?: Array<any> | null,
 *   pools?: Array<any> | null,
 *   network?: any,
 *   currentHeight?: number,
 *   snapshotHeight?: number,
 *   secondsPerBlock?: number
 * }} input
 */
export function buildInFlightModel(input = {}) {
  const rawStreaming = Array.isArray(input.streamingSwaps) ? input.streamingSwaps : [];
  const maxOpenStreamingHeight = extractMaxStreamingSwapHeight(rawStreaming);
  const currentHeight = Math.max(num(input.currentHeight), maxOpenStreamingHeight);
  // Queue stall/delay checks compare swap & outbound heights against the block
  // at which the snapshot was actually captured, not a newer WebSocket head
  // while REST queue snapshots are stale/delayed.
  const observedSnapshotHeight = num(input.snapshotHeight) > 0
    ? Math.max(num(input.snapshotHeight), maxOpenStreamingHeight)
    : currentHeight;
  const secondsPerBlock = num(input.secondsPerBlock) > 0
    ? num(input.secondsPerBlock)
    : DEFAULT_SECONDS_PER_BLOCK;

  const priceMap = buildAssetUsdPriceMap(input.pools || [], input.network || null);
  const halts = buildHaltsModel(
    input.mimir || {},
    input.inboundAddresses || [],
    currentHeight,
    secondsPerBlock
  );

  const mimirUpper = new Map(
    input.mimir && typeof input.mimir === 'object'
      ? Object.entries(input.mimir).map(([k, v]) => [String(k).toUpperCase(), num(v)])
      : []
  );
  const advSwapQueueEnabled = (mimirUpper.get('ENABLEADVSWAPQUEUE') || 0) > 0;
  const rapidSwapMax = advSwapQueueEnabled
    ? Math.max(1, Math.floor(mimirUpper.get('ADVSWAPQUEUERAPIDSWAPMAX') || 1))
    : 1;

  const rawCompletedStreaming = Array.isArray(input.completedStreamingSwaps)
    ? input.completedStreamingSwaps
    : [];
  const rawQueueSwaps = Array.isArray(input.queueSwaps) ? input.queueSwaps : [];
  const rawLimitList = Array.isArray(input.limitSwaps?.limit_swaps)
    ? input.limitSwaps.limit_swaps
    : Array.isArray(input.limitSwaps)
      ? input.limitSwaps
      : [];
  const rawOutbound = Array.isArray(input.outboundQueue) ? input.outboundQueue : [];
  const rawScheduled = Array.isArray(input.scheduledOutbounds) ? input.scheduledOutbounds : [];
  const rawBlame = Array.isArray(input.blameNodes) ? input.blameNodes : [];
  const rawTradeUnits = Array.isArray(input.tradeUnits) ? input.tradeUnits : [];
  const swapFeeRuneE8Map = new Map();
  if (input.swapFeeRuneE8ByTx && typeof input.swapFeeRuneE8ByTx === 'object') {
    for (const [id, feeE8] of Object.entries(input.swapFeeRuneE8ByTx)) {
      const normalizedId = String(id || '').trim().toUpperCase();
      const normalizedFee = String(feeE8 ?? '').trim();
      if (normalizedId && /^\d+$/.test(normalizedFee)) {
        swapFeeRuneE8Map.set(normalizedId, normalizedFee);
      }
    }
  }

  const swapAffiliateMap = new Map();
  if (input.swapAffiliateByTx && typeof input.swapAffiliateByTx === 'object') {
    for (const [id, route] of Object.entries(input.swapAffiliateByTx)) {
      const normalizedId = String(id || '').trim().toUpperCase();
      const normalizedRoute = splitAffiliateRoute(route).join('/');
      if (normalizedId && normalizedRoute) {
        swapAffiliateMap.set(normalizedId, normalizedRoute);
      }
    }
  }

  function resolveSwapAffiliateData(txId, memo = '') {
    const route = swapAffiliateMap.get(String(txId || '').trim().toUpperCase())
      || extractSwapMemoAffiliateRoute(memo);
    return {
      affiliateRoute: route,
      affiliates: resolveInFlightAffiliates(route)
    };
  }

  function resolveSwapTcFee(txId, successfulSubSwaps, inE8) {
    const feeE8Str = swapFeeRuneE8Map.get(String(txId || '').trim().toUpperCase());
    if (feeE8Str !== undefined) {
      const feeE8Num = Number(feeE8Str);
      if (Number.isFinite(feeE8Num) && feeE8Num >= 0) {
        return {
          tcFeeRune: feeE8Num / E8,
          tcFeeUsd: priceAssetAmountUsd('THOR.RUNE', feeE8Num, priceMap)
        };
      }
    }
    if (successfulSubSwaps === 0 && inE8 <= 0) {
      return { tcFeeRune: 0, tcFeeUsd: 0 };
    }
    return { tcFeeRune: null, tcFeeUsd: null };
  }

  // Deduplicate streaming swaps vs standing limit swaps by tx_id
  const limitTxIds = new Set();
  for (const item of rawQueueSwaps) {
    if (String(item?.swap_type || '').toLowerCase() === 'limit' && item?.tx?.id) {
      limitTxIds.add(String(item.tx.id).toUpperCase());
    }
  }
  for (const item of rawLimitList) {
    const id = item?.swap?.tx?.id;
    if (id) limitTxIds.add(String(id).toUpperCase());
  }

  const streamingByTxId = new Map();
  for (const swap of rawStreaming) {
    const id = String(swap?.tx_id || '').trim().toUpperCase();
    if (id) streamingByTxId.set(id, swap);
  }

  // 1A. Market Streaming Swaps (strictly excluding limit swaps)
  const marketStreamingRows = [];
  for (const swap of rawStreaming) {
    const txId = String(swap?.tx_id || '').trim();
    if (!txId || limitTxIds.has(txId.toUpperCase()) || isLikelyLimitSwapStreamingEntry(swap, input.mimir)) continue;

    const source = parseInFlightAsset(swap.source_asset);
    const target = parseInFlightAsset(swap.target_asset);
    const quantity = Math.max(0, Math.floor(num(swap.quantity)));
    const count = Math.max(0, Math.floor(num(swap.count)));
    // THORNode proto3 json:"interval,omitempty" omits interval when interval === 0 (rapid swap).
    const interval = swap.interval === undefined || swap.interval === null
      ? 0
      : Math.max(0, Math.floor(num(swap.interval)));
    const isRapid = interval === 0;
    const effectiveInterval = isRapid ? 1 : interval;
    const rapidMaxPerBlock = isRapid ? rapidSwapMax : 1;
    const initialHeight = Math.max(0, Math.floor(num(swap.initial_height)));
    const lastHeight = Math.max(0, Math.floor(num(swap.last_height)));

    const depositE8 = num(swap.deposit);
    const inE8 = num(swap.in);
    const outE8 = num(swap.out);
    const depositAmount = depositE8 / E8;
    const inAmount = inE8 / E8;
    const outAmount = outE8 / E8;

    const depositUsd = priceAssetAmountUsd(source.raw, depositE8, priceMap);
    const inUsd = priceAssetAmountUsd(source.raw, inE8, priceMap);
    const outUsd = priceAssetAmountUsd(target.raw, outE8, priceMap);

    const progressPct = quantity > 0
      ? Math.min(100, Math.round((count / quantity) * 100))
      : depositE8 > 0
        ? Math.min(100, Math.round((inE8 / depositE8) * 100))
        : 0;

    const remainingSubSwaps = Math.max(0, quantity - count);
    const failedSwaps = Array.isArray(swap.failed_swaps) ? swap.failed_swaps : [];
    const failedSwapReasons = Array.isArray(swap.failed_swap_reasons) ? swap.failed_swap_reasons : [];
    const failedCount = failedSwaps.length;
    const successfulSubSwaps = Math.max(0, count - failedCount);
    const attemptCount = Math.max(count, failedCount);
    const failedPct = failedCount > 0 && attemptCount > 0
      ? Math.min(100, (failedCount / attemptCount) * 100)
      : 0;
    const { tcFeeRune, tcFeeUsd } = resolveSwapTcFee(txId, successfulSubSwaps, inE8);
    const { affiliateRoute, affiliates } = resolveSwapAffiliateData(txId);

    const tradingHalted =
      (source.chain !== 'THOR' && isChainInSet(source.chain, halts.tradingHaltedChains)) ||
      (target.chain !== 'THOR' && isChainInSet(target.chain, halts.tradingHaltedChains)) ||
      halts.tradingHaltedChains.has('*');

    const stalledBlocks = observedSnapshotHeight > 0 && lastHeight > 0 && remainingSubSwaps > 0
      ? Math.max(0, observedSnapshotHeight - (lastHeight + effectiveInterval))
      : 0;

    const isPaused = tradingHalted || stalledBlocks > Math.max(10, effectiveInterval * 2);
    const etaMaxBlocks = isPaused ? null : remainingSubSwaps * effectiveInterval;
    const etaMinBlocks = isPaused
      ? null
      : isRapid && rapidMaxPerBlock > 1
        ? (remainingSubSwaps > 0 ? Math.ceil(remainingSubSwaps / rapidMaxPerBlock) : 0)
        : etaMaxBlocks;
    const etaBlocks = etaMaxBlocks;
    const etaMinSeconds = etaMinBlocks !== null ? etaMinBlocks * secondsPerBlock : null;
    const etaMaxSeconds = etaMaxBlocks !== null ? etaMaxBlocks * secondsPerBlock : null;
    const etaSeconds = etaMaxSeconds;

    marketStreamingRows.push({
      txId,
      source,
      target,
      destination: String(swap.destination || ''),
      quantity,
      count,
      interval,
      isRapid,
      rapidMaxPerBlock,
      initialHeight,
      lastHeight,
      depositAmount,
      inAmount,
      outAmount,
      depositUsd,
      inUsd,
      outUsd,
      progressPct,
      remainingSubSwaps,
      successfulSubSwaps,
      failedCount,
      failedPct,
      failedSwapReasons,
      tcFeeRune,
      tcFeeUsd,
      affiliateRoute,
      affiliates,
      tradingHalted,
      stalledBlocks,
      isPaused,
      etaBlocks,
      etaMinBlocks,
      etaMaxBlocks,
      etaSeconds,
      etaMinSeconds,
      etaMaxSeconds,
      isCompleted: false,
      isRefunded: false,
      completedHeight: 0
    });
  }

  const seenMarketStreamingTxIds = new Set(
    marketStreamingRows.map((row) => row.txId.toUpperCase())
  );

  for (const swap of rawCompletedStreaming) {
    const txId = String(swap?.tx_id || '').trim();
    const txUpper = txId.toUpperCase();
    if (
      !txId
      || limitTxIds.has(txUpper)
      || seenMarketStreamingTxIds.has(txUpper)
      || isLikelyLimitSwapStreamingEntry(swap, input.mimir)
    ) continue;

    const source = parseInFlightAsset(swap.source_asset);
    const target = parseInFlightAsset(swap.target_asset);
    const quantity = Math.max(0, Math.floor(num(swap.quantity)));
    const rawCount = Math.max(0, Math.floor(num(swap.count)));
    const count = rawCount > 0 ? rawCount : quantity;
    const interval = swap.interval === undefined || swap.interval === null
      ? 0
      : Math.max(0, Math.floor(num(swap.interval)));
    const isRapid = interval === 0;
    const rapidMaxPerBlock = isRapid ? rapidSwapMax : 1;
    const initialHeight = Math.max(0, Math.floor(num(swap.initial_height)));
    const lastHeight = Math.max(0, Math.floor(num(swap.last_height)));
    const completedHeight = Math.max(0, Math.floor(num(swap.completed_height || lastHeight || observedSnapshotHeight)));
    // Exclude swaps that started and finished within a single block (e.g. a
    // rapid swap executing 3/3 sub-swaps in one block).
    if (!isMultiBlockCompletedStreamingSwap(swap, { completedHeight, rapidSwapMax })) {
      continue;
    }
    // Drop completed rows from an older block if open swaps in this same snapshot
    // are already past that height (e.g. WS listener temporarily lagged REST).
    if (maxOpenStreamingHeight > 0 && completedHeight > 0 && completedHeight < maxOpenStreamingHeight) {
      continue;
    }
    seenMarketStreamingTxIds.add(txUpper);

    const depositE8 = num(swap.deposit);
    const inE8 = num(swap.in);
    const outE8 = num(swap.out);
    const depositAmount = depositE8 / E8;
    const inAmount = inE8 / E8;
    const outAmount = outE8 / E8;

    const depositUsd = priceAssetAmountUsd(source.raw, depositE8, priceMap);
    const inUsd = priceAssetAmountUsd(source.raw, inE8, priceMap);
    const outUsd = priceAssetAmountUsd(target.raw, outE8, priceMap);

    const failedSwaps = Array.isArray(swap.failed_swaps) ? swap.failed_swaps : [];
    const failedSwapReasons = Array.isArray(swap.failed_swap_reasons) ? swap.failed_swap_reasons : [];
    const failedCount = failedSwaps.length;
    const successfulSubSwaps = Math.max(0, count - failedCount);
    const attemptCount = Math.max(count, failedCount);
    const failedPct = failedCount > 0 && attemptCount > 0
      ? Math.min(100, (failedCount / attemptCount) * 100)
      : 0;
    const isRefunded = failedCount > 0 && failedCount >= Math.max(count, 1) && outE8 <= 0;
    const { tcFeeRune, tcFeeUsd } = resolveSwapTcFee(txId, successfulSubSwaps, inE8);
    const { affiliateRoute, affiliates } = resolveSwapAffiliateData(txId);

    marketStreamingRows.push({
      txId,
      source,
      target,
      destination: String(swap.destination || ''),
      quantity,
      count,
      interval,
      isRapid,
      rapidMaxPerBlock,
      initialHeight,
      lastHeight,
      depositAmount,
      inAmount,
      outAmount,
      depositUsd,
      inUsd,
      outUsd,
      progressPct: 100,
      remainingSubSwaps: 0,
      successfulSubSwaps,
      failedCount,
      failedPct,
      failedSwapReasons,
      tcFeeRune,
      tcFeeUsd,
      affiliateRoute,
      affiliates,
      tradingHalted: false,
      stalledBlocks: 0,
      isPaused: false,
      etaBlocks: null,
      etaMinBlocks: null,
      etaMaxBlocks: null,
      etaSeconds: null,
      etaMinSeconds: null,
      etaMaxSeconds: null,
      isCompleted: true,
      isRefunded,
      completedHeight
    });
  }

  const streamingSortRank = (row) => {
    if (!row.isCompleted) {
      if (row.tradingHalted) return 4;
      if (row.isPaused) return 3;
      return 0;
    }
    return row.isRefunded ? 2 : 1;
  };
  marketStreamingRows.sort((a, b) => {
    const rankDiff = streamingSortRank(a) - streamingSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    const usdDiff = (b.depositUsd ?? -1) - (a.depositUsd ?? -1);
    if (usdDiff !== 0) return usdDiff;
    return b.initialHeight - a.initialHeight || a.txId.localeCompare(b.txId);
  });

  const openStreamingRows = marketStreamingRows.filter((row) => !row.isCompleted);
  const completedStreamingRows = marketStreamingRows.filter((row) => row.isCompleted);
  const succeededCompletedRows = completedStreamingRows.filter((row) => !row.isRefunded);
  const refundedCompletedRows = completedStreamingRows.filter((row) => row.isRefunded);
  const activeStreamingRows = openStreamingRows.filter((row) => !row.isPaused);
  const pausedStreamingRows = openStreamingRows.filter((row) => row.isPaused);
  const haltedStreamingRows = openStreamingRows.filter((row) => row.tradingHalted);
  const stalledStreamingRows = openStreamingRows.filter((row) => !row.tradingHalted && row.isPaused);

  const marketStreaming = {
    count: openStreamingRows.length,
    activeCount: activeStreamingRows.length,
    activeDepositUsd: activeStreamingRows.reduce((sum, row) => sum + (row.depositUsd || 0), 0),
    haltedCount: haltedStreamingRows.length,
    haltedDepositUsd: haltedStreamingRows.reduce((sum, row) => sum + (row.depositUsd || 0), 0),
    stalledCount: stalledStreamingRows.length,
    stalledDepositUsd: stalledStreamingRows.reduce((sum, row) => sum + (row.depositUsd || 0), 0),
    pausedCount: pausedStreamingRows.length,
    pausedDepositUsd: pausedStreamingRows.reduce((sum, row) => sum + (row.depositUsd || 0), 0),
    completedCount: completedStreamingRows.length,
    completedDepositUsd: completedStreamingRows.reduce((sum, row) => sum + (row.depositUsd || 0), 0),
    succeededCompletedCount: succeededCompletedRows.length,
    succeededCompletedDepositUsd: succeededCompletedRows.reduce((sum, row) => sum + (row.depositUsd || 0), 0),
    refundedCount: refundedCompletedRows.length,
    refundedDepositUsd: refundedCompletedRows.reduce((sum, row) => sum + (row.depositUsd || 0), 0),
    rapidCount: openStreamingRows.filter((row) => row.isRapid).length,
    rapidSwapMax,
    totalDepositUsd: openStreamingRows.reduce((sum, row) => sum + (row.depositUsd || 0), 0),
    failingCount: openStreamingRows.filter((row) => row.failedCount > 0).length,
    rows: marketStreamingRows
  };

  // 1B. Standing / Open Limit Swaps (including those currently streaming)
  const limitRows = [];
  for (const item of rawLimitList) {
    const swap = item?.swap;
    const txId = String(swap?.tx?.id || '').trim();
    if (!txId) continue;

    const coin = Array.isArray(swap?.tx?.coins) ? swap.tx.coins[0] : null;
    const source = parseInFlightAsset(coin?.asset);
    const target = parseInFlightAsset(swap?.target_asset);
    const state = swap?.state || {};
    const streamingMatch = streamingByTxId.get(txId.toUpperCase()) || null;

    const depositE8 = num(streamingMatch?.deposit ?? state.deposit ?? coin?.amount);
    const inE8 = num(streamingMatch?.in ?? state.in);
    const outE8 = num(streamingMatch?.out ?? state.out);
    const remainingE8 = Math.max(0, depositE8 - inE8);

    const depositAmount = depositE8 / E8;
    const inAmount = inE8 / E8;
    const outAmount = outE8 / E8;
    const depositUsd = priceAssetAmountUsd(source.raw, depositE8, priceMap);
    const remainingUsd = priceAssetAmountUsd(source.raw, remainingE8, priceMap);
    const filledPct = depositE8 > 0 ? Math.min(100, (inE8 / depositE8) * 100) : 0;

    const failedSwaps = Array.isArray(streamingMatch?.failed_swaps)
      ? streamingMatch.failed_swaps
      : Array.isArray(state.failed_swaps)
        ? state.failed_swaps
        : [];
    const failedSwapReasons = Array.isArray(streamingMatch?.failed_swap_reasons)
      ? streamingMatch.failed_swap_reasons
      : Array.isArray(state.failed_swap_reasons)
        ? state.failed_swap_reasons
        : [];

    const tradingHalted =
      (source.chain !== 'THOR' && isChainInSet(source.chain, halts.tradingHaltedChains)) ||
      (target.chain !== 'THOR' && isChainInSet(target.chain, halts.tradingHaltedChains)) ||
      halts.tradingHaltedChains.has('*');

    const ageBlocks = Math.max(0, Math.floor(num(item?.blocks_since_created)));
    const expiryBlocks = Math.max(0, Math.floor(num(item?.time_to_expiry_blocks)));

    const streamingCount = Math.max(0, Math.floor(num(streamingMatch?.count ?? state.count)));
    const limitFailedCount = failedSwaps.length;
    const limitSuccessfulSubSwaps = Math.max(0, streamingCount - limitFailedCount);
    const limitAttemptCount = Math.max(streamingCount, limitFailedCount);
    const limitFailedPct = limitFailedCount > 0 && limitAttemptCount > 0
      ? Math.min(100, (limitFailedCount / limitAttemptCount) * 100)
      : 0;
    const { tcFeeRune: limitTcFeeRune, tcFeeUsd: limitTcFeeUsd } = resolveSwapTcFee(
      txId,
      limitSuccessfulSubSwaps,
      inE8
    );
    const { affiliateRoute: limitAffiliateRoute, affiliates: limitAffiliates } = resolveSwapAffiliateData(
      txId,
      swap?.tx?.memo || ''
    );

    limitRows.push({
      txId,
      source,
      target,
      destination: String(swap?.destination || ''),
      depositAmount,
      inAmount,
      outAmount,
      depositUsd,
      remainingUsd,
      filledPct,
      tradeTargetAmount: num(swap?.trade_target) / E8,
      ratio: String(item?.ratio || ''),
      ageBlocks,
      ageSeconds: ageBlocks * secondsPerBlock,
      expiryBlocks,
      expirySeconds: expiryBlocks * secondsPerBlock,
      isStreaming: Boolean(streamingMatch),
      streamingCount,
      successfulSubSwaps: limitSuccessfulSubSwaps,
      failedCount: limitFailedCount,
      failedPct: limitFailedPct,
      failedSwapReasons,
      tcFeeRune: limitTcFeeRune,
      tcFeeUsd: limitTcFeeUsd,
      affiliateRoute: limitAffiliateRoute,
      affiliates: limitAffiliates,
      tradingHalted
    });
  }

  limitRows.sort((a, b) => {
    if (a.tradingHalted !== b.tradingHalted) return a.tradingHalted ? 1 : -1;
    const usdDiff = (b.depositUsd ?? -1) - (a.depositUsd ?? -1);
    if (usdDiff !== 0) return usdDiff;
    return a.ageBlocks - b.ageBlocks || a.txId.localeCompare(b.txId);
  });

  // Compute pair totals and USD directly from priced rows rather than THORNode's
  // /thorchain/queue/limit_swaps/summary total_value_usd, which currently inverts
  // GetUncappedShare(runeValue, dollarsPerRune, 1e8) by dividing instead of multiplying
  // by dollarsPerRune.
  /** @type {Map<string, { source: any, target: any, count: number, valueUsd: number }>} */
  const pairMap = new Map();
  for (const row of limitRows) {
    const key = `${row.source.raw.toUpperCase()}->${row.target.raw.toUpperCase()}`;
    if (!pairMap.has(key)) {
      pairMap.set(key, { source: row.source, target: row.target, count: 0, valueUsd: 0 });
    }
    const entry = pairMap.get(key);
    entry.count += 1;
    entry.valueUsd += row.remainingUsd ?? row.depositUsd ?? 0;
  }

  const topPairs = [...pairMap.values()]
    .filter((pair) => pair.count > 0)
    .sort((a, b) => b.valueUsd - a.valueUsd || b.count - a.count);

  const summaryTotalCount = num(input.limitSummary?.total_limit_swaps);
  const activeLimitRows = limitRows.filter((row) => !row.tradingHalted);
  const haltedLimitRows = limitRows.filter((row) => row.tradingHalted);
  const activeLimitValueUsd = activeLimitRows.reduce((sum, row) => sum + (row.remainingUsd ?? row.depositUsd ?? 0), 0);
  const haltedLimitValueUsd = haltedLimitRows.reduce((sum, row) => sum + (row.remainingUsd ?? row.depositUsd ?? 0), 0);

  const limitSwaps = {
    totalCount: summaryTotalCount > 0 ? summaryTotalCount : limitRows.length,
    loadedCount: limitRows.length,
    activeCount: activeLimitRows.length,
    activeValueUsd: activeLimitValueUsd,
    haltedCount: haltedLimitRows.length,
    haltedValueUsd: haltedLimitValueUsd,
    streamingCount: limitRows.filter((row) => row.isStreaming).length,
    totalValueUsd: activeLimitValueUsd + haltedLimitValueUsd,
    topPairs,
    rows: limitRows
  };

  // 2A. Scheduled Outbounds (Security-Delayed)
  const scheduledRows = rawScheduled.map((item, idx) => {
    const chain = String(item?.chain || '').trim().toUpperCase() || 'UNKNOWN';
    const asset = parseInFlightAsset(item?.coin?.asset);
    const amountE8 = num(item?.coin?.amount);
    const releaseHeight = Math.max(0, Math.floor(num(item?.height)));
    const blocksRemaining = currentHeight > 0 && releaseHeight > 0
      ? Math.max(0, releaseHeight - currentHeight)
      : 0;
    const memoType = classifyOutboundMemo(item?.memo || item?.original_memo);
    const signingHalted = isChainInSet(chain, halts.signingHaltedChains);

    return {
      renderKey: `${String(item?.in_hash || '')}:${chain}:${asset.raw}:${releaseHeight}:${idx}`,
      inHash: String(item?.in_hash || ''),
      chain,
      asset,
      amount: amountE8 / E8,
      valueUsd: priceAssetAmountUsd(asset.raw, amountE8, priceMap),
      memoType,
      memo: String(item?.memo || ''),
      toAddress: String(item?.to_address || ''),
      vaultPubKey: String(item?.vault_pub_key || ''),
      vaultShort: shortSuffix(item?.vault_pub_key, 4),
      releaseHeight,
      blocksRemaining,
      etaSeconds: blocksRemaining * secondsPerBlock,
      cloutSpentRune: num(item?.clout_spent) / E8,
      signingHalted
    };
  }).sort((a, b) => a.releaseHeight - b.releaseHeight || (b.valueUsd ?? 0) - (a.valueUsd ?? 0));

  const scheduledValueRune = num(input.queueSummary?.scheduled_outbound_value) / E8;
  const scheduledCloutRune = num(input.queueSummary?.scheduled_outbound_clout) / E8;
  const scheduledValueUsdFromQueue = scheduledValueRune > 0
    ? priceAssetAmountUsd('THOR.RUNE', num(input.queueSummary?.scheduled_outbound_value), priceMap)
    : 0;
  const scheduledRowsUsd = scheduledRows.reduce((sum, row) => sum + (row.valueUsd || 0), 0);

  const scheduledOutbounds = {
    count: scheduledRows.length,
    totalValueUsd: scheduledRowsUsd > 0 ? scheduledRowsUsd : (scheduledValueUsdFromQueue || 0),
    scheduledValueRune,
    scheduledCloutRune,
    rows: scheduledRows
  };

  // 2B. Immediate Outbound Queue (Waiting for Keysign / Broadcast)
  const outboundRows = rawOutbound.map((item, idx) => {
    const chain = String(item?.chain || '').trim().toUpperCase() || 'UNKNOWN';
    const asset = parseInFlightAsset(item?.coin?.asset);
    const amountE8 = num(item?.coin?.amount);
    const targetHeight = Math.max(0, Math.floor(num(item?.height)));
    const memoType = classifyOutboundMemo(item?.memo || item?.original_memo);
    const signingHalted = isChainInSet(chain, halts.signingHaltedChains);

    /** @type {'signing_paused' | 'scheduled_retry' | 'delayed' | 'signing'} */
    let status = 'signing';
    let blocksDelta = 0;
    if (signingHalted) {
      status = 'signing_paused';
      blocksDelta = observedSnapshotHeight > 0 && targetHeight > 0 ? targetHeight - observedSnapshotHeight : 0;
    } else if (observedSnapshotHeight > 0 && targetHeight > observedSnapshotHeight) {
      status = 'scheduled_retry';
      blocksDelta = targetHeight - observedSnapshotHeight;
    } else if (observedSnapshotHeight > 0 && targetHeight > 0 && observedSnapshotHeight - targetHeight > 20) {
      status = 'delayed';
      blocksDelta = observedSnapshotHeight - targetHeight;
    }

    return {
      renderKey: `${String(item?.in_hash || '')}:${chain}:${asset.raw}:${targetHeight}:${idx}`,
      inHash: String(item?.in_hash || ''),
      chain,
      asset,
      amount: amountE8 / E8,
      valueUsd: priceAssetAmountUsd(asset.raw, amountE8, priceMap),
      memoType,
      memo: String(item?.memo || ''),
      toAddress: String(item?.to_address || ''),
      vaultPubKey: String(item?.vault_pub_key || ''),
      vaultShort: shortSuffix(item?.vault_pub_key, 4),
      targetHeight,
      signingHalted,
      status,
      blocksDelta
    };
  });

  /** @type {Map<string, any>} */
  const outboundByChainMap = new Map();
  /** @type {Map<string, { type: string, count: number, totalUsd: number }>} */
  const outboundByMemoMap = new Map();

  for (const row of outboundRows) {
    if (!outboundByChainMap.has(row.chain)) {
      outboundByChainMap.set(row.chain, {
        chain: row.chain,
        count: 0,
        totalUsd: 0,
        signingHalted: row.signingHalted,
        memoCounts: new Map(),
        items: []
      });
    }
    const group = outboundByChainMap.get(row.chain);
    group.count += 1;
    group.totalUsd += row.valueUsd || 0;
    group.signingHalted = group.signingHalted || row.signingHalted;
    group.memoCounts.set(row.memoType, (group.memoCounts.get(row.memoType) || 0) + 1);
    group.items.push(row);

    if (!outboundByMemoMap.has(row.memoType)) {
      outboundByMemoMap.set(row.memoType, { type: row.memoType, count: 0, totalUsd: 0 });
    }
    const memoBucket = outboundByMemoMap.get(row.memoType);
    memoBucket.count += 1;
    memoBucket.totalUsd += row.valueUsd || 0;
  }

  const outboundByChain = [...outboundByChainMap.values()]
    .map((group) => {
      group.items.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1) || a.targetHeight - b.targetHeight);
      const memoBreakdown = [...group.memoCounts.entries()]
        .map(([type, count]) => ({ type, count }))
        .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
      return {
        chain: group.chain,
        count: group.count,
        totalUsd: group.totalUsd,
        signingHalted: group.signingHalted,
        memoBreakdown,
        items: group.items
      };
    })
    .sort((a, b) => b.count - a.count || b.totalUsd - a.totalUsd || a.chain.localeCompare(b.chain));

  const outboundByMemo = [...outboundByMemoMap.values()]
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));

  const outboundQueue = {
    count: outboundRows.length,
    reportedCount: num(input.queueSummary?.outbound ?? outboundRows.length),
    totalUsd: outboundRows.reduce((sum, row) => sum + (row.valueUsd || 0), 0),
    signingPausedCount: outboundRows.filter((row) => row.signingHalted).length,
    byChain: outboundByChain,
    byMemo: outboundByMemo,
    rows: outboundRows
  };

  // 2B-combined: Unified Outbounds grouped by asset (Scheduled + Immediate)
  /** @type {Map<string, any>} */
  const outboundByAssetMap = new Map();
  const combinedOutbounds = [
    ...scheduledRows.map((row) => ({ ...row, queueKind: /** @type {'scheduled'} */ ('scheduled') })),
    ...outboundRows.map((row) => ({ ...row, queueKind: /** @type {'immediate'} */ ('immediate') }))
  ];

  for (const row of combinedOutbounds) {
    const key = row.asset.poolKey || row.asset.raw || `${row.chain}.UNKNOWN`;
    if (!outboundByAssetMap.has(key)) {
      outboundByAssetMap.set(key, {
        key,
        chain: row.chain,
        asset: row.asset,
        totalAmount: 0,
        totalUsd: 0,
        scheduledCount: 0,
        immediateCount: 0,
        totalCount: 0,
        signingHalted: row.signingHalted,
        soonestScheduledEtaSeconds: null,
        memoCounts: new Map(),
        items: []
      });
    }
    const group = outboundByAssetMap.get(key);
    group.totalAmount += row.amount || 0;
    group.totalUsd += row.valueUsd || 0;
    group.totalCount += 1;
    group.signingHalted = group.signingHalted || row.signingHalted;
    if (row.queueKind === 'scheduled') {
      group.scheduledCount += 1;
      if (
        group.soonestScheduledEtaSeconds === null ||
        row.etaSeconds < group.soonestScheduledEtaSeconds
      ) {
        group.soonestScheduledEtaSeconds = row.etaSeconds;
      }
    } else {
      group.immediateCount += 1;
    }
    group.memoCounts.set(row.memoType, (group.memoCounts.get(row.memoType) || 0) + 1);
    group.items.push(row);
  }

  const outboundByAsset = [...outboundByAssetMap.values()]
    .map((group) => {
      group.items.sort((a, b) => {
        if (a.queueKind !== b.queueKind) return a.queueKind === 'scheduled' ? -1 : 1;
        if (a.queueKind === 'scheduled') {
          return a.releaseHeight - b.releaseHeight || (b.valueUsd ?? -1) - (a.valueUsd ?? -1);
        }
        return (b.valueUsd ?? -1) - (a.valueUsd ?? -1) || a.targetHeight - b.targetHeight;
      });
      const memoBreakdown = [...group.memoCounts.entries()]
        .map(([type, count]) => ({ type, count }))
        .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
      return {
        key: group.key,
        chain: group.chain,
        asset: group.asset,
        totalAmount: group.totalAmount,
        totalUsd: group.totalUsd,
        scheduledCount: group.scheduledCount,
        immediateCount: group.immediateCount,
        totalCount: group.totalCount,
        signingHalted: group.signingHalted,
        soonestScheduledEtaSeconds: group.soonestScheduledEtaSeconds,
        memoBreakdown,
        items: group.items
      };
    })
    .sort((a, b) => b.totalUsd - a.totalUsd || b.totalCount - a.totalCount || a.asset.label.localeCompare(b.asset.label));

  // 2C. TSS Blame (Keysign & Keygen)
  const blameRows = rawBlame.map((node) => {
    const nodeAddress = String(node?.node_address || '').trim();
    const operatorAddress = String(node?.node_operator_address || '').trim();
    const keysignSinceChurn = Math.max(0, Math.floor(num(node?.keysign_blame_count_since_churn)));
    const keygenSinceChurn = Math.max(0, Math.floor(num(node?.keygen_blame_count_since_churn)));
    const keysignTotal = Math.max(0, Math.floor(num(node?.keysign_blame_count_total)));
    const keygenTotal = Math.max(0, Math.floor(num(node?.keygen_blame_count_total)));

    return {
      nodeAddress,
      nodeShort: shortSuffix(nodeAddress, 4),
      operatorAddress,
      operatorShort: shortSuffix(operatorAddress, 4),
      keysignSinceChurn,
      keygenSinceChurn,
      totalSinceChurn: keysignSinceChurn + keygenSinceChurn,
      keysignTotal,
      keygenTotal,
      totalAllTime: keysignTotal + keygenTotal
    };
  }).filter((row) => row.nodeAddress);

  const sortBlame = (a, b) => (
    b.totalSinceChurn - a.totalSinceChurn ||
    b.keysignSinceChurn - a.keysignSinceChurn ||
    b.totalAllTime - a.totalAllTime ||
    a.nodeAddress.localeCompare(b.nodeAddress)
  );

  const sinceChurnRows = blameRows.filter((row) => row.totalSinceChurn > 0).sort(sortBlame);
  const allTimeRows = blameRows.filter((row) => row.totalAllTime > 0).sort(sortBlame);

  const tssBlame = {
    totalNodes: blameRows.length,
    nodesWithKeysignSinceChurn: blameRows.filter((row) => row.keysignSinceChurn > 0).length,
    nodesWithKeygenSinceChurn: blameRows.filter((row) => row.keygenSinceChurn > 0).length,
    nodesWithAnySinceChurn: sinceChurnRows.length,
    totalKeysignSinceChurn: blameRows.reduce((sum, row) => sum + row.keysignSinceChurn, 0),
    totalKeygenSinceChurn: blameRows.reduce((sum, row) => sum + row.keygenSinceChurn, 0),
    sinceChurnRows,
    allTimeRows
  };

  // 2D. Trade Asset Balances (sorted lowest USD balance to highest)
  const poolByKey = new Map(
    (Array.isArray(input.pools) ? input.pools : [])
      .filter((pool) => pool?.asset)
      .map((pool) => [String(pool.asset).trim().toUpperCase(), pool])
  );
  const seenTradeAssets = new Set();
  const tradeAssetRows = [];

  for (const entry of rawTradeUnits) {
    const asset = parseInFlightAsset(entry?.asset);
    if (!asset.poolKey || asset.chain === 'THOR') continue;
    const pool = poolByKey.get(asset.poolKey) || null;
    const depthE8 = Math.max(0, num(entry?.depth));
    const unitsE8 = Math.max(0, num(entry?.units));
    const poolStatus = String(pool?.status || 'None');
    // Skip dead zero-balance trade unit rows that do not belong to an Available pool.
    if (depthE8 <= 0 && poolStatus !== 'Available') continue;

    seenTradeAssets.add(asset.poolKey);
    const balance = depthE8 / E8;
    const balanceUsd = priceAssetAmountUsd(asset.raw, depthE8, priceMap);
    const poolDepth = num(pool?.balance_asset) / E8;
    const pctOfPool = poolDepth > 0 ? (balance / poolDepth) * 100 : null;
    const tradingHalted = isChainInSet(asset.chain, halts.tradingHaltedChains);

    tradeAssetRows.push({
      key: asset.poolKey,
      asset,
      balance,
      units: unitsE8 / E8,
      balanceUsd,
      poolDepth,
      pctOfPool,
      poolStatus,
      isAvailable: poolStatus === 'Available',
      tradingHalted
    });
  }

  for (const [poolKey, pool] of poolByKey.entries()) {
    if (seenTradeAssets.has(poolKey)) continue;
    if (String(pool?.status || '') !== 'Available') continue;
    const asset = parseInFlightAsset(poolKey);
    if (!asset.poolKey || asset.chain === 'THOR') continue;

    tradeAssetRows.push({
      key: poolKey,
      asset,
      balance: 0,
      units: 0,
      balanceUsd: 0,
      poolDepth: num(pool?.balance_asset) / E8,
      pctOfPool: 0,
      poolStatus: 'Available',
      isAvailable: true,
      tradingHalted: isChainInSet(asset.chain, halts.tradingHaltedChains)
    });
  }

  tradeAssetRows.sort((a, b) => {
    const aUsd = a.balanceUsd ?? -1;
    const bUsd = b.balanceUsd ?? -1;
    if (aUsd !== bUsd) return aUsd - bUsd;
    if (a.balance !== b.balance) return a.balance - b.balance;
    return a.asset.label.localeCompare(b.asset.label);
  });

  const availableTradeRows = tradeAssetRows.filter((row) => row.isAvailable);
  const tradeAssets = {
    totalCount: tradeAssetRows.length,
    availableCount: availableTradeRows.length,
    totalUsd: tradeAssetRows.reduce((sum, row) => sum + (row.balanceUsd || 0), 0),
    availableTotalUsd: availableTradeRows.reduce((sum, row) => sum + (row.balanceUsd || 0), 0),
    rows: tradeAssetRows
  };

  return {
    currentHeight,
    snapshotHeight: observedSnapshotHeight,
    secondsPerBlock,
    marketStreaming,
    limitSwaps,
    scheduledOutbounds,
    outboundQueue,
    outboundByAsset,
    tssBlame,
    tradeAssets,
    halts
  };
}
