/**
 * THORChain Affiliate / Interface Catalog
 *
 * Runtime-neutral brand catalog shared by backend ingestion/read-models and
 * frontend presentation. Maps individual THORName affiliate codes to canonical
 * brands, display names, logos, and deterministic chart colors.
 */

export const AFFILIATE_BRANDS = Object.freeze([
  { id: 'thorchain-org', name: 'swap.THORChain.org', codes: ['sto'], logo: '/assets/coins/RUNE-ICON.svg', color: '#18e078' },
  { id: 'trust-wallet', name: 'Trust Wallet', codes: ['t1', 'ti', 'te', 'te-ios', 'tb', 'td', 'tr'], logo: '/assets/services/trustwallet.svg', color: '#3375bb' },
  { id: 'thorwallet', name: 'THORWallet', codes: ['w1', 'tw', 'wr', 'tgt', 'thorwallet'], logo: '/assets/coins/tgt-logo.png', color: '#00d2a0' },
  { id: 'swapkit', name: 'SwapKit', codes: ['-_', '_', 'sk'], logo: '/assets/services/swapkit.svg', color: '#8b7cf6' },
  { id: 'thorswap', name: 'THORSwap', codes: ['t', '-t', 'tl', 'ts'], logo: '/assets/services/thorswap.png', color: '#38bdf8' },
  { id: 'ledger', name: 'Ledger Live', codes: ['ll', 'l1', 'ls'], logo: '/assets/services/ledger.svg', color: '#e5e7eb' },
  { id: 'lifi', name: 'Li.Fi', codes: ['lifi'], logo: '/assets/services/lifi.svg', color: '#e879f9' },
  { id: 'asgardex', name: 'ASGARDEX', codes: ['dx', 'asgardex'], logo: '/assets/services/asgardex.png', color: '#2dd4bf' },
  { id: 'vultisig', name: 'Vultisig', codes: ['v0', 'v7', 'va', 'vi', 'v'], logo: '/assets/services/vultisig.svg', color: '#60a5fa' },
  { id: 'tangem', name: 'Tangem', codes: ['tan'], logo: '/assets/services/tangem.png', color: '#f59e0b' },
  { id: 'gem-wallet', name: 'Gem Wallet', codes: ['g1'], logo: '/assets/services/gemwallet.png', color: '#34d399' },
  { id: 'edge', name: 'Edge Wallet', codes: ['ej'], logo: '/assets/services/edge.svg', color: '#0ea5e9' },
  { id: 'bitget', name: 'Bitget Wallet', codes: ['bgw', 'bk'], logo: '/assets/services/bitget.svg', color: '#22d3ee' },
  { id: 'shapeshift', name: 'ShapeShift', codes: ['ss', 'shapeshift', 'thor1xmaggkcln5m5fnha2780xrdrulmplvfrz6wj3l'], logo: '/assets/services/shapeshift.svg', color: '#6366f1' },
  { id: 'ctrl', name: 'CTRL', codes: ['xdf', 'ahi'], logo: '/assets/services/CTRL.svg', color: '#fb7185' },
  { id: 'okx', name: 'OKX Wallet', codes: ['okw'], logo: '/assets/services/okx.svg', color: '#d4d4d8' },
  { id: 'onekey', name: 'OneKey', codes: ['oky', 'ok', 'onekey'], logo: '/assets/services/onekey.png', color: '#10b981' },
  { id: 'trezor', name: 'Trezor', codes: ['trz'], logo: '/assets/services/trezor.svg', color: '#4ade80' },
  { id: 'symbiosis', name: 'Symbiosis', codes: ['symbiosis', 'sy'], logo: '/assets/services/symbiosis.svg', color: '#a3e635' },
  { id: 'houdini', name: 'Houdini Swap', codes: ['hkw'], logo: '/assets/services/houdini.png', color: '#a78bfa' },
  { id: 'nativeswap', name: 'NativeSwap', codes: ['ns'], logo: '/assets/services/nativeswap.png', color: '#fb923c' },
  { id: 'unstoppable', name: 'Unstoppable', codes: ['uws', 'hrz', 'hrz_ios'], logo: '/assets/services/unstoppable.png', color: '#facc15' },
  { id: 'keystone', name: 'Keystone', codes: ['kns'], logo: '/assets/services/keystone.png', color: '#3b82f6' },
  { id: 'thordex', name: 'THORDEX', codes: ['tdex', 'thordex'], logo: '/assets/services/thordex.png', color: '#06b6d4' },
  { id: 'cake-wallet', name: 'Cake Wallet', codes: ['c', 'cake', 'cwt', 'cakewallet'], logo: '/assets/services/cakewallet.png', color: '#3b82f6' },
  { id: 'zengo', name: 'Zengo', codes: ['zg', 'zengo'], logo: '/assets/services/zengo.svg', color: '#22c55e' },
  { id: 'rango', name: 'Rango', codes: ['rg', 'ro'], logo: '/assets/services/rango.png', color: '#818cf8' },
  { id: 'keepkey', name: 'KeepKey', codes: ['kk', 'keep'], logo: '/assets/services/keepkey.png', color: '#eab308' },
  { id: 'rujira', name: 'Rujira', codes: ['rj'], logo: '/assets/coins/RUJI.svg', color: '#c084fc' },
  { id: 'leodex', name: 'LeoDex', codes: ['leo'], logo: '/assets/services/leodex.png', color: '#f97316' },
  { id: 'defispot', name: 'DefiSpot', codes: ['ds'], logo: '/assets/services/defispot.png', color: '#ec4899' },
  { id: 'jumper', name: 'Jumper', codes: ['jmp'], logo: '/assets/services/jumper.png', color: '#a855f7' },
  { id: 'coolwallet', name: 'CoolWallet', codes: ['cbx'], logo: '/assets/services/coolwallet.png', color: '#f59e0b' },
  { id: 'cacao', name: 'CacaoSwap', codes: ['cs', 'cb'], logo: '/assets/services/cacaoswap.png', color: '#14b8a6' },
  { id: 'instaswap', name: 'InstaSwap', codes: ['is'], logo: '/assets/services/instaswap.png', color: '#22c55e' },
  { id: 'ironwallet', name: 'IronWallet', codes: ['few'], logo: '/assets/services/ironwallet.png', color: '#3b82f6' },
  { id: 'coinex', name: 'CoinEx Wallet', codes: ['mis'], logo: '/assets/services/coinex.svg', color: '#0ead98' },
  { id: 'tokenpocket', name: 'TokenPocket', codes: ['tps'], logo: '/assets/services/tokenpocket.png', color: '#2563eb' },
  { id: 'safepal', name: 'SafePal', codes: ['hvl'], logo: '/assets/services/safepal.png', color: '#6366f1' },
  { id: 'xverse', name: 'Xverse', codes: ['xv'], logo: '/assets/services/xverse.png', color: '#f97316' },
  { id: 'clypto', name: 'Clypto', codes: ['c1'], logo: '/assets/services/clypto.png', color: '#8b5cf6' },
  { id: 'zypto', name: 'Zypto', codes: ['zyp'], logo: '/assets/services/zypto.png', color: '#4ade80' },
  { id: 'moca', name: 'Moca', codes: ['moca', 'ma'], logo: '/assets/services/moca.png', color: '#e5e7eb' },
  { id: 'coin98', name: 'Coin98', codes: ['c98'], logo: '/assets/services/coin98.png', color: '#eab308' },
  { id: 'astrolescent', name: 'Astrolescent', codes: ['dp'], logo: '/assets/services/astrolescent.png', color: '#38bdf8' },
  { id: 'wagmi', name: 'WAGMI', codes: ['wgm'], logo: '/assets/services/wagmi.png', color: '#a855f7' },
  { id: 'biorbank', name: 'BiorBank', codes: ['byb'], logo: '/assets/services/biorbank.png', color: '#3b82f6' },
  { id: 'depouch', name: 'Depouch', codes: ['dh'], logo: '/assets/services/depouch.png', color: '#94a3b8' },
  { id: 'ninerealms', name: 'Nine Realms', codes: ['nr'], logo: '/assets/services/ninerealms.png', color: '#94a3b8' }
]);

const FALLBACK_COLORS = Object.freeze([
  '#78b0ff', '#f2be36', '#18e078', '#38bdf8', '#c084fc',
  '#fb923c', '#2dd4bf', '#f472b6', '#a3e635', '#94a3b8'
]);

const BRAND_BY_ID = new Map();
const BRAND_BY_CODE = new Map();

for (const brand of AFFILIATE_BRANDS) {
  BRAND_BY_ID.set(brand.id, brand);
  for (const code of brand.codes) {
    BRAND_BY_CODE.set(code.toLowerCase(), brand);
  }
}

export function normalizeAffiliateCode(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function splitAffiliateRoute(routeKey) {
  const raw = String(routeKey ?? '').trim();
  if (!raw) return [];
  const seen = new Set();
  const out = [];
  for (const part of raw.split('/')) {
    const code = normalizeAffiliateCode(part);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

export function deterministicAffiliateColor(key) {
  const str = String(key || '');
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = ((hash * 31) + str.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_COLORS[hash % FALLBACK_COLORS.length];
}

export function formatRawAffiliateCode(code) {
  const raw = String(code || '').trim();
  if (!raw) return 'Unaffiliated';
  if (/^thor1[a-z0-9]{20,}$/i.test(raw)) {
    return `${raw.slice(0, 9)}…${raw.slice(-4)}`;
  }
  return raw;
}

export function getAffiliateBrandById(brandId) {
  return BRAND_BY_ID.get(String(brandId || '').trim().toLowerCase()) || null;
}

export function resolveAffiliateCodeMeta(code) {
  const normalized = normalizeAffiliateCode(code);
  if (!normalized) return null;
  const brand = BRAND_BY_CODE.get(normalized);
  if (brand) {
    return {
      code: normalized,
      brandId: brand.id,
      name: brand.name,
      logo: brand.logo,
      color: brand.color,
      known: true
    };
  }
  return {
    code: normalized,
    brandId: normalized,
    name: formatRawAffiliateCode(normalized),
    logo: '',
    color: deterministicAffiliateColor(normalized),
    known: false
  };
}

export function resolveAffiliateBrandMeta(brandOrCode) {
  const normalized = normalizeAffiliateCode(brandOrCode);
  if (!normalized) return null;
  const byId = BRAND_BY_ID.get(normalized);
  if (byId) {
    return {
      id: byId.id,
      name: byId.name,
      logo: byId.logo,
      color: byId.color,
      codes: [...byId.codes],
      known: true
    };
  }
  const byCode = BRAND_BY_CODE.get(normalized);
  if (byCode) {
    return {
      id: byCode.id,
      name: byCode.name,
      logo: byCode.logo,
      color: byCode.color,
      codes: [...byCode.codes],
      known: true
    };
  }
  return {
    id: normalized,
    name: formatRawAffiliateCode(normalized),
    logo: '',
    color: deterministicAffiliateColor(normalized),
    codes: [normalized],
    known: false
  };
}

/**
 * Codes that frequently operate at 0 bps affiliate fee (or are major brands
 * worth seeding into discovery even before an affiliate fee event occurs).
 */
export const ZERO_FEE_DISCOVERY_CODES = Object.freeze([
  'sto', 'tdex', 'w1', 't1', '-_', 'dx', 'l1', 'tan', 'v7', 'v0', 'g1', 'ej', 't', 'bgw', 'ss', 'trz'
]);
