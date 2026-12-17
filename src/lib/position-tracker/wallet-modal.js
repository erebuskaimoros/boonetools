/**
 * Pure wallet modal configuration, Ledger/Keystore derivation path presets,
 * custom BIP32 path parsing, keystore JSON validation, and Ledger error formatting.
 *
 * Derivation path conventions follow swap.thorchain.org (ledger.tsx) and
 * asgardex-desktop (derivationPath.ts) for @tcswap/wallets/ledger & keystore.
 */

export const TRACKED_CHAINS = [
  'THOR',
  'BTC',
  'ETH',
  'BSC',
  'AVAX',
  'BASE',
  'LTC',
  'BCH',
  'DOGE',
  'GAIA',
  'XRP',
  'SOL',
  'TRON',
  'ZEC'
];

export const LEDGER_EVM_CHAINS = ['ETH', 'BSC', 'BASE', 'AVAX'];

export const LEDGER_TARGETS = [
  'THOR',
  'EVM',
  'BTC',
  'BCH',
  'LTC',
  'DOGE',
  'GAIA',
  'XRP',
  'TRON',
  'ZEC'
];

export const CHAIN_META = {
  THOR: { label: 'THORChain', app: 'THORChain', icon: '/assets/chains/THOR.svg' },
  EVM: { label: 'EVMs', app: 'Ethereum', icon: '/assets/chains/ETH.svg', chains: LEDGER_EVM_CHAINS },
  BTC: { label: 'Bitcoin', app: 'Bitcoin', icon: '/assets/chains/BTC.svg' },
  ETH: { label: 'Ethereum', app: 'Ethereum', icon: '/assets/chains/ETH.svg' },
  BSC: { label: 'BNB Chain', app: 'Ethereum', icon: '/assets/chains/BSC.svg' },
  AVAX: { label: 'Avalanche', app: 'Ethereum', icon: '/assets/chains/AVAX.svg' },
  BASE: { label: 'Base', app: 'Ethereum', icon: '/assets/chains/BASE.svg' },
  LTC: { label: 'Litecoin', app: 'Litecoin', icon: '/assets/chains/LTC.svg' },
  BCH: { label: 'Bitcoin Cash', app: 'Bitcoin Cash', icon: '/assets/chains/BCH.svg' },
  DOGE: { label: 'Dogecoin', app: 'Dogecoin', icon: '/assets/chains/DOGE.svg' },
  GAIA: { label: 'Cosmos', app: 'Cosmos', icon: '/assets/chains/GAIA.svg' },
  XRP: { label: 'XRP Ledger', app: 'XRP', icon: '/assets/chains/XRP.svg' },
  SOL: { label: 'Solana', app: 'Solana', icon: '/assets/chains/SOL.svg' },
  TRON: { label: 'TRON', app: 'Tron', icon: '/assets/chains/TRON.svg' },
  ZEC: { label: 'Zcash', app: 'Zcash', icon: '/assets/chains/ZEC.svg' }
};

export const WALLETS = [
  { option: 'WALLETCONNECT', key: 'walletconnect', label: 'WalletConnect', icon: '/assets/wallets/walletconnect.svg', thor: true, kind: 'remote' },
  { option: 'VULTISIG', key: 'vultisig', label: 'Vultisig', icon: '/assets/wallets/vultisig.svg', thor: true, kind: 'browser', installUrl: 'https://vultisig.com' },
  { option: 'CTRL', key: 'ctrl', label: 'CTRL (XDEFI)', icon: '/assets/wallets/ctrl.svg', thor: true, kind: 'browser', installUrl: 'https://ctrl.xyz' },
  { option: 'KEPLR', key: 'keplr', label: 'Keplr', icon: '/assets/wallets/keplr.svg', thor: true, kind: 'browser', installUrl: 'https://www.keplr.app' },
  { option: 'LEAP', key: 'leap', label: 'Leap', icon: null, badge: 'LP', thor: true, kind: 'browser', installUrl: 'https://www.leapwallet.io' },
  { option: 'COSMOSTATION', key: 'cosmostation', label: 'Cosmostation', icon: null, badge: 'CS', thor: true, kind: 'browser', installUrl: 'https://www.cosmostation.io' },
  { option: 'LEDGER', key: 'ledger', label: 'Ledger', icon: '/assets/wallets/ledger.svg', thor: true, kind: 'ledger', installUrl: 'https://www.ledger.com' },
  { option: 'KEYSTORE', key: 'keystore', label: 'Keystore', icon: '/assets/wallets/keystore.svg', thor: true, kind: 'keystore' },
  { option: 'METAMASK', key: 'metamask', label: 'MetaMask', icon: '/assets/wallets/metamask.svg', thor: false, kind: 'browser', installUrl: 'https://metamask.io' },
  { option: 'OKX', key: 'okx', label: 'OKX', icon: '/assets/wallets/okx.svg', thor: false, kind: 'browser', installUrl: 'https://web3.okx.com' },
  { option: 'PHANTOM', key: 'phantom', label: 'Phantom', icon: '/assets/wallets/phantom.svg', thor: false, kind: 'browser', installUrl: 'https://phantom.app' }
];

const CUSTOM_PRESET_ID = 'custom';
const MAX_DERIVATION_INDEX = 2147483647;

/**
 * Format a 4- or 5-segment numeric derivation path into standard BIP32 notation.
 * Hardens the first 3 segments (purpose, coin_type, account), matching @tcswap/helpers.
 */
export function formatDerivationPath(pathArray) {
  if (!Array.isArray(pathArray) || (pathArray.length !== 4 && pathArray.length !== 5)) {
    return '';
  }
  const [purpose, coinType, account, changeOrIndex, addressIndex] = pathArray;
  return pathArray.length === 4
    ? `m/${purpose}'/${coinType}'/${account}'/${changeOrIndex}`
    : `m/${purpose}'/${coinType}'/${account}'/${changeOrIndex}/${addressIndex}`;
}

export function parseDerivationIndex(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return 0;
  if (!/^\d+$/.test(text)) return 0;
  const parsed = Number.parseInt(text, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.min(parsed, MAX_DERIVATION_INDEX);
}

const STANDARD_PRESETS = {
  thor_default: {
    id: 'thor_default',
    title: 'Default',
    template: "m/44'/931'/0'/0/{index}",
    build: (index) => [44, 931, 0, 0, index]
  },
  thor_account: {
    id: 'thor_account',
    title: 'Account index',
    template: "m/44'/931'/{index}'/0/0",
    build: (index) => [44, 931, index, 0, 0]
  },
  evm_ledger_live: {
    id: 'evm_ledger_live',
    title: 'Ledger Live',
    template: "m/44'/60'/{index}'/0/0",
    build: (index) => [44, 60, index, 0, 0]
  },
  evm_metamask: {
    id: 'evm_metamask',
    title: 'MetaMask / BIP44',
    template: "m/44'/60'/0'/0/{index}",
    build: (index) => [44, 60, 0, 0, index]
  },
  evm_legacy: {
    id: 'evm_legacy',
    title: 'Legacy (MEW)',
    template: "m/44'/60'/0'/{index}",
    build: (index) => [44, 60, 0, index]
  },
  btc_segwit: {
    id: 'btc_segwit',
    title: 'Native SegWit',
    template: "m/84'/0'/0'/0/{index}",
    build: (index) => [84, 0, 0, 0, index]
  },
  btc_segwit_live: {
    id: 'btc_segwit_live',
    title: 'Native SegWit (Ledger Live)',
    template: "m/84'/0'/{index}'/0/0",
    build: (index) => [84, 0, index, 0, 0]
  },
  btc_taproot: {
    id: 'btc_taproot',
    title: 'Taproot',
    template: "m/86'/0'/0'/0/{index}",
    build: (index) => [86, 0, 0, 0, index]
  },
  bch_default: {
    id: 'bch_default',
    title: 'Default',
    template: "m/44'/145'/0'/0/{index}",
    build: (index) => [44, 145, 0, 0, index]
  },
  bch_account: {
    id: 'bch_account',
    title: 'Ledger Live',
    template: "m/44'/145'/{index}'/0/0",
    build: (index) => [44, 145, index, 0, 0]
  },
  ltc_segwit: {
    id: 'ltc_segwit',
    title: 'Native SegWit',
    template: "m/84'/2'/0'/0/{index}",
    build: (index) => [84, 2, 0, 0, index]
  },
  ltc_segwit_live: {
    id: 'ltc_segwit_live',
    title: 'Native SegWit (Ledger Live)',
    template: "m/84'/2'/{index}'/0/0",
    build: (index) => [84, 2, index, 0, 0]
  },
  doge_default: {
    id: 'doge_default',
    title: 'Default',
    template: "m/44'/3'/0'/0/{index}",
    build: (index) => [44, 3, 0, 0, index]
  },
  doge_account: {
    id: 'doge_account',
    title: 'Ledger Live',
    template: "m/44'/3'/{index}'/0/0",
    build: (index) => [44, 3, index, 0, 0]
  },
  gaia_default: {
    id: 'gaia_default',
    title: 'Default',
    template: "m/44'/118'/0'/0/{index}",
    build: (index) => [44, 118, 0, 0, index]
  },
  gaia_account: {
    id: 'gaia_account',
    title: 'Account index',
    template: "m/44'/118'/{index}'/0/0",
    build: (index) => [44, 118, index, 0, 0]
  },
  xrp_default: {
    id: 'xrp_default',
    title: 'Default',
    template: "m/44'/144'/0'/0/{index}",
    build: (index) => [44, 144, 0, 0, index]
  },
  xrp_account: {
    id: 'xrp_account',
    title: 'Account index',
    template: "m/44'/144'/{index}'/0/0",
    build: (index) => [44, 144, index, 0, 0]
  },
  tron_default: {
    id: 'tron_default',
    title: 'Default',
    template: "m/44'/195'/0'/0/{index}",
    build: (index) => [44, 195, 0, 0, index]
  },
  tron_account: {
    id: 'tron_account',
    title: 'Account index',
    template: "m/44'/195'/{index}'/0/0",
    build: (index) => [44, 195, index, 0, 0]
  },
  zec_default: {
    id: 'zec_default',
    title: 'Default',
    template: "m/44'/133'/0'/0/{index}",
    build: (index) => [44, 133, 0, 0, index]
  },
  zec_account: {
    id: 'zec_account',
    title: 'Account index',
    template: "m/44'/133'/{index}'/0/0",
    build: (index) => [44, 133, index, 0, 0]
  }
};

const TARGET_PRESET_MAP = {
  THOR: ['thor_default', 'thor_account'],
  EVM: ['evm_ledger_live', 'evm_metamask', 'evm_legacy'],
  BTC: ['btc_segwit', 'btc_segwit_live', 'btc_taproot'],
  BCH: ['bch_default', 'bch_account'],
  LTC: ['ltc_segwit', 'ltc_segwit_live'],
  DOGE: ['doge_default', 'doge_account'],
  GAIA: ['gaia_default', 'gaia_account'],
  XRP: ['xrp_default', 'xrp_account'],
  TRON: ['tron_default', 'tron_account'],
  ZEC: ['zec_default', 'zec_account']
};

export function getLedgerDerivationPresets(target) {
  const ids = TARGET_PRESET_MAP[target] || TARGET_PRESET_MAP.THOR;
  return [
    ...ids.map((id) => STANDARD_PRESETS[id]),
    { id: CUSTOM_PRESET_ID, title: 'Custom path', template: "m/purpose'/coin'/account'/0/index", build: null }
  ];
}

export function buildLedgerDerivationPath(presetId, index = 0) {
  const preset = STANDARD_PRESETS[presetId];
  if (!preset) return null;
  const safeIndex = parseDerivationIndex(index);
  const pathArray = preset.build(safeIndex);
  return {
    pathArray,
    pathString: formatDerivationPath(pathArray)
  };
}

/**
 * Parse a user-entered BIP32 path string (e.g. "m/44'/931'/1'/0/2" or "44'/60'/0'/0")
 * into a 4- or 5-element numeric DerivationPathArray for @tcswap/wallets/ledger.
 */
export function parseCustomDerivationPath(input) {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) {
    return { pathArray: null, pathString: '', error: 'Enter a derivation path such as m/44\'/931\'/0\'/0/0.' };
  }

  const normalized = trimmed.replace(/^m\//i, '');
  const parts = normalized.split('/');
  if (parts.length !== 4 && parts.length !== 5) {
    return { pathArray: null, pathString: '', error: 'Path must have 4 or 5 segments (e.g. m/44\'/931\'/0\'/0/0).' };
  }

  const numbers = [];
  for (const part of parts) {
    const match = /^(\d+)['hH]?$/.exec(part.trim());
    if (!match) {
      return { pathArray: null, pathString: '', error: `Invalid path segment "${part}". Use numeric segments like 44'/931'/0'/0/0.` };
    }
    const value = Number.parseInt(match[1], 10);
    if (!Number.isFinite(value) || value < 0 || value > MAX_DERIVATION_INDEX) {
      return { pathArray: null, pathString: '', error: `Path segment "${part}" is out of range.` };
    }
    numbers.push(value);
  }

  return {
    pathArray: numbers,
    pathString: formatDerivationPath(numbers),
    error: ''
  };
}

export function resolveLedgerTargets(supportedChains = []) {
  const supportedSet = new Set(Array.isArray(supportedChains) ? supportedChains : []);
  return LEDGER_TARGETS.filter((target) => {
    if (target === 'EVM') return LEDGER_EVM_CHAINS.some((chain) => supportedSet.has(chain));
    return supportedSet.has(target);
  });
}

export function resolveLedgerConnectChains(target, supportedChains = []) {
  const supportedSet = new Set(Array.isArray(supportedChains) ? supportedChains : []);
  if (target === 'EVM') {
    return LEDGER_EVM_CHAINS.filter((chain) => supportedSet.has(chain));
  }
  return supportedSet.has(target) ? [target] : [];
}

/**
 * Sort wallets for the modal sidebar:
 * 1. Already connected
 * 2. Detected browser extensions
 * 3. WalletConnect (remote) + Ledger + Keystore
 * 4. Undetected browser extensions
 * Stable within each tier using the WALLETS declaration order.
 */
export function orderWallets(wallets, { availableSet = new Set(), connectedSet = new Set() } = {}) {
  const rank = (wallet) => {
    if (connectedSet.has(wallet.option)) return 0;
    if (wallet.kind === 'browser' && availableSet.has(wallet.option)) return 1;
    if (wallet.kind === 'remote') return 2;
    if (wallet.kind === 'ledger' || wallet.kind === 'keystore') return 3;
    return 4;
  };
  return wallets
    .map((wallet, index) => ({ wallet, index, rank: rank(wallet) }))
    .sort((left, right) => (left.rank !== right.rank ? left.rank - right.rank : left.index - right.index))
    .map((entry) => entry.wallet);
}

export function normalizeSeedPhrase(raw) {
  const phrase = String(raw ?? '').trim().replace(/\s+/g, ' ');
  const words = phrase ? phrase.split(' ') : [];
  return {
    phrase,
    wordCount: words.length,
    validLength: words.length === 12 || words.length === 15 || words.length === 18 || words.length === 21 || words.length === 24
  };
}

export function parseKeystoreJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? ''));
  } catch {
    return { keystore: null, error: 'That file is not valid JSON. Choose an exported keystore (.json or .txt) file.' };
  }

  const cryptoSection = parsed?.crypto || parsed?.Crypto;
  if (!parsed || typeof parsed !== 'object' || !cryptoSection?.ciphertext || !cryptoSection?.kdf) {
    return { keystore: null, error: 'That file does not look like an encrypted keystore file.' };
  }

  return { keystore: parsed, error: '' };
}

export function keystorePathPreview(index = 0) {
  const safeIndex = parseDerivationIndex(index);
  return `THOR m/44'/931'/0'/0/${safeIndex} · BTC m/84'/0'/0'/0/${safeIndex} · EVM m/44'/60'/0'/0/${safeIndex}`;
}

export function describeLedgerError(error, target = 'THOR') {
  const raw = String(error?.message || error || '').trim();
  const lower = raw.toLowerCase();
  const appName = CHAIN_META[target]?.app || target;

  if (!raw) return `Could not connect Ledger (${appName}). Unlock the device, open the ${appName} app, and try again.`;
  if (lower.includes('0x5515') || lower.includes('locked')) {
    return `Your Ledger is locked. Unlock it, open the ${appName} app, and try again.`;
  }
  if (lower.includes('0x6511') || lower.includes('0x6d00') || lower.includes('0x6e00') || lower.includes('app does not seem to be open') || lower.includes('cla_not_supported') || lower.includes('ins_not_supported')) {
    return `Open the ${appName} app on your Ledger device and try again.`;
  }
  if (lower.includes('0x6985') || lower.includes('denied') || lower.includes('rejected')) {
    return 'Connection was rejected on your Ledger device.';
  }
  if (lower.includes('no device selected') || lower.includes('user cancelled') || lower.includes('transportopenusercancelled')) {
    return 'No Ledger device was selected in the browser prompt.';
  }
  if (lower.includes('webhid') || lower.includes('webusb') || lower.includes('not supported')) {
    return 'Ledger USB requires a Chromium-based browser (Chrome, Brave, Edge) with WebHID/WebUSB enabled.';
  }
  if (lower.includes('busy') || lower.includes('unable to claim interface') || lower.includes('already open')) {
    return 'Ledger USB is busy in another app or tab (such as Ledger Live). Close it and try again.';
  }
  return raw;
}
