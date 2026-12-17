import {
  DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS,
  MAX_OBSERVED_BLOCK_TIME_SECONDS,
  MIN_OBSERVED_BLOCK_TIME_SECONDS,
  estimateTargetHeightCountdown
} from '../thorchain-block-time.js';

export const CHURN_TRACKER_SCHEMA_VERSION = 1;

const E8 = 1e8;
const XMR_MIN_VALIDITY_SECONDS = 360; // 6 minutes (ThorNode handler_tss.go XMRMonovaultKeygen)
const BFT_MIN_VALIDATORS = 4;

const DEFAULT_CHURN_CONFIG = Object.freeze({
  churnInterval: 43_200,
  churnRetryInterval: 720,
  keygenRetryInterval: 100,
  asgardSize: 20,
  desiredValidatorSet: 120,
  numberOfNewNodesPerChurn: 4,
  churnMigrateRounds: 5,
  fundMigrationInterval: 360,
  signingTransactionPeriod: 300,
  maxAbsentKeygenReporters: 1,
  haltChurningRaw: 0,
  pauseChurnOnSigningHalt: 1,
  enableMonovaultKeygen: 0
});

// Chain dust thresholds in 1e8 base units (matching ThorNode common/chain.go).
const CHAIN_DUST_THRESHOLD_E8 = Object.freeze({
  BTC: 10_000,
  BCH: 10_000,
  LTC: 10_000,
  DOGE: 100_000_000,
  XRP: 100_000_000,
  SOL: 100_000,
  XMR: 10_000,
  TRON: 100_000,
  ETH: 0,
  AVAX: 0,
  BSC: 0,
  BASE: 0,
  GAIA: 0,
  THOR: 0
});

const SUB_DUST_USD_THRESHOLD = 1;
const SUB_DUST_MAX_AMOUNT_E8 = 50_000;

const KNOWN_PLAIN_EVENT_KEYS = new Set([
  'pubkey',
  'height',
  'members',
  'reason',
  'round',
  'is_unicast',
  'blame',
  'median_duration_ms',
  'status',
  'vault',
  'message',
  'msg',
  'memo',
  'chain',
  'type',
  'action',
  'module',
  'sender',
  'node_address',
  'former',
  'current'
]);

function numberValue(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function intValue(value, fallback = 0) {
  const numeric = numberValue(value, NaN);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function round1(value) {
  const numeric = numberValue(value, 0);
  return Math.round(numeric * 10) / 10;
}

function round2(value) {
  const numeric = numberValue(value, 0);
  return Math.round(numeric * 100) / 100;
}

function clampSecondsPerBlock(value) {
  const numeric = numberValue(value, 0);
  if (numeric <= 0) return DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS;
  return Math.min(
    MAX_OBSERVED_BLOCK_TIME_SECONDS,
    Math.max(MIN_OBSERVED_BLOCK_TIME_SECONDS, numeric)
  );
}

function toIsoTimestamp(value, fallbackMs = Date.now()) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  const safeMs = Number.isFinite(Number(fallbackMs)) && Number(fallbackMs) > 0
    ? Number(fallbackMs)
    : Date.now();
  return new Date(safeMs).toISOString();
}

function resolveAnchorTimeMs(asOf, nowMs) {
  const explicitNow = numberValue(nowMs, 0);
  if (explicitNow > 0) return explicitNow;
  const parsedAsOf = Date.parse(String(asOf || ''));
  if (Number.isFinite(parsedAsOf) && parsedAsOf > 0) return parsedAsOf;
  return Date.now();
}

function shortSuffix(value, chars = 4) {
  const text = String(value || '').trim();
  if (!text) return '';
  return `.${text.slice(-chars)}`;
}

function buildMimirMap(mimir) {
  const map = new Map();
  if (!mimir || typeof mimir !== 'object' || Array.isArray(mimir)) return map;
  for (const [key, value] of Object.entries(mimir)) {
    const normalized = String(key || '').trim().toUpperCase();
    if (!normalized) continue;
    map.set(normalized, value);
  }
  return map;
}

function isMimirFlagActive(rawValue, currentHeight) {
  const numeric = intValue(rawValue, 0);
  if (numeric <= 0) return false;
  const height = intValue(currentHeight, 0);
  if (height <= 0) return true;
  return numeric <= height;
}

function resolveConfigInt(mimirByKey, int64Constants, mimirKey, constantKey, fallback) {
  const rawMimir = mimirByKey.get(mimirKey);
  if (rawMimir !== undefined && rawMimir !== null && rawMimir !== '') {
    const parsed = Number(rawMimir);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.trunc(parsed);
    }
  }
  if (int64Constants && typeof int64Constants === 'object') {
    const rawConstant = int64Constants[constantKey]
      ?? int64Constants[mimirKey]
      ?? int64Constants[constantKey.toLowerCase()];
    if (rawConstant !== undefined && rawConstant !== null && rawConstant !== '') {
      const parsed = Number(rawConstant);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.trunc(parsed);
      }
    }
  }
  return fallback;
}

/**
 * Resolve effective THORChain churn and fund-migration parameters by applying
 * Mimir overrides (>= 0) on top of /thorchain/constants int_64_values.
 */
export function resolveChurnConfig(mimir = {}, constants = {}) {
  const mimirByKey = buildMimirMap(mimir);
  const int64Constants = constants?.int_64_values && typeof constants.int_64_values === 'object'
    ? constants.int_64_values
    : (constants && typeof constants === 'object' ? constants : {});

  const churnInterval = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'CHURNINTERVAL',
    'ChurnInterval',
    DEFAULT_CHURN_CONFIG.churnInterval
  );
  const churnRetryInterval = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'CHURNRETRYINTERVAL',
    'ChurnRetryInterval',
    DEFAULT_CHURN_CONFIG.churnRetryInterval
  );
  const keygenRetryInterval = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'KEYGENRETRYINTERVAL',
    'KeygenRetryInterval',
    DEFAULT_CHURN_CONFIG.keygenRetryInterval
  );
  const rawAsgardSize = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'ASGARDSIZE',
    'AsgardSize',
    DEFAULT_CHURN_CONFIG.asgardSize
  );
  const asgardSize = Math.max(1, rawAsgardSize || DEFAULT_CHURN_CONFIG.asgardSize);
  const desiredValidatorSet = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'DESIREDVALIDATORSET',
    'DesiredValidatorSet',
    DEFAULT_CHURN_CONFIG.desiredValidatorSet
  );
  const numberOfNewNodesPerChurn = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'NUMBEROFNEWNODESPERCHURN',
    'NumberOfNewNodesPerChurn',
    DEFAULT_CHURN_CONFIG.numberOfNewNodesPerChurn
  );
  const rawMigrateRounds = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'CHURNMIGRATEROUNDS',
    'ChurnMigrateRounds',
    DEFAULT_CHURN_CONFIG.churnMigrateRounds
  );
  const churnMigrateRounds = Math.max(2, rawMigrateRounds);
  const fundMigrationInterval = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'FUNDMIGRATIONINTERVAL',
    'FundMigrationInterval',
    DEFAULT_CHURN_CONFIG.fundMigrationInterval
  );
  const signingTransactionPeriod = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'SIGNINGTRANSACTIONPERIOD',
    'SigningTransactionPeriod',
    DEFAULT_CHURN_CONFIG.signingTransactionPeriod
  );
  const maxAbsentKeygenReporters = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'MAXABSENTKEYGENREPORTERS',
    'MaxAbsentKeygenReporters',
    DEFAULT_CHURN_CONFIG.maxAbsentKeygenReporters
  );
  const haltChurningRaw = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'HALTCHURNING',
    'HaltChurning',
    DEFAULT_CHURN_CONFIG.haltChurningRaw
  );
  const pauseChurnOnSigningHalt = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'PAUSECHURNONSIGNINGHALT',
    'PauseChurnOnSigningHalt',
    DEFAULT_CHURN_CONFIG.pauseChurnOnSigningHalt
  );
  const enableMonovaultKeygen = resolveConfigInt(
    mimirByKey,
    int64Constants,
    'ENABLEMONOVAULTKEYGEN',
    'EnableMonovaultKeygen',
    DEFAULT_CHURN_CONFIG.enableMonovaultKeygen
  );

  return {
    churnInterval,
    churnRetryInterval,
    keygenRetryInterval,
    asgardSize,
    desiredValidatorSet,
    numberOfNewNodesPerChurn,
    churnMigrateRounds,
    fundMigrationInterval,
    signingTransactionPeriod,
    maxAbsentKeygenReporters,
    haltChurningRaw,
    pauseChurnOnSigningHalt,
    enableMonovaultKeygen
  };
}

function decodeBase64Ascii(text) {
  if (typeof text !== 'string' || text.length < 4 || text.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+=*$/.test(text)) return null;
  try {
    let decoded;
    if (typeof Buffer !== 'undefined') {
      decoded = Buffer.from(text, 'base64').toString('utf8');
      if (Buffer.from(decoded, 'utf8').toString('base64') !== text) return null;
    } else if (typeof atob === 'function' && typeof btoa === 'function') {
      decoded = atob(text);
      if (btoa(decoded) !== text) return null;
    } else {
      return null;
    }
    if (decoded.length > 0 && /^[\x20-\x7E]*$/.test(decoded)) {
      return decoded;
    }
  } catch {
    return null;
  }
  return null;
}

function readCometEventAttrs(event) {
  const attrs = {};
  const list = Array.isArray(event?.attributes) ? event.attributes : [];
  for (const attr of list) {
    const rawKey = String(attr?.key ?? '').trim();
    const rawVal = attr?.value == null ? '' : String(attr.value);
    if (!rawKey) continue;

    // CometBFT 0.38 emits plain UTF-8 attributes; CometBFT 0.34 emits base64.
    // Detect base64 strictly via the attribute key so plain values like "true"
    // or numeric heights are never mistakenly base64-decoded.
    const isPlainKey = KNOWN_PLAIN_EVENT_KEYS.has(rawKey) || /^[a-z][a-z0-9_]*$/.test(rawKey);
    if (isPlainKey) {
      attrs[rawKey] = rawVal.trim();
      continue;
    }

    const decodedKey = decodeBase64Ascii(rawKey);
    if (decodedKey && /^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(decodedKey)) {
      const decodedVal = decodeBase64Ascii(rawVal);
      attrs[decodedKey.trim()] = (decodedVal ?? rawVal).trim();
    } else {
      attrs[rawKey] = rawVal.trim();
    }
  }
  return attrs;
}

function splitCsvUnique(value) {
  const text = String(value || '').trim();
  if (!text) return [];
  const seen = new Set();
  const items = [];
  for (const raw of text.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  return items;
}

function extractTxList(txsInput) {
  if (Array.isArray(txsInput)) return txsInput;
  if (Array.isArray(txsInput?.result?.txs)) return txsInput.result.txs;
  if (Array.isArray(txsInput?.txs)) return txsInput.txs;
  return [];
}

/**
 * Parse CometBFT RPC `/tx_search` results for TSS keygen lifecycle events:
 * `tss_keygen_success`, `tss_keygen_failure`, `tss_keygen` (median duration),
 * and `security` init-vault chain-mismatch events.
 */
export function parseTssKeygenTxSearchResults(txs, minHeight = 0) {
  const list = extractTxList(txs);
  const floorHeight = Math.max(0, intValue(minHeight, 0));

  /** @type {Map<string, any>} */
  const successesByPubKey = new Map();
  /** @type {Record<string, number>} */
  const durationsByPubKey = {};
  /** @type {Map<string, any>} */
  const failuresByKey = new Map();
  let chainMismatchDetected = false;

  for (const tx of list) {
    if (!tx || typeof tx !== 'object') continue;
    const txResult = tx.tx_result || tx.result || tx;
    if (txResult?.code !== undefined && intValue(txResult.code, 0) !== 0) continue;

    const txHeight = Math.max(0, intValue(tx.height, 0));
    const txId = String(tx.hash || tx.tx_id || '').trim().toUpperCase();
    const events = Array.isArray(txResult?.events) ? txResult.events : [];

    for (const event of events) {
      const type = String(event?.type || '').trim();
      if (!type) continue;

      if (type === 'tss_keygen') {
        const attrs = readCometEventAttrs(event);
        const pubKey = String(attrs.pubkey || attrs.pub_key || '').trim();
        const duration = numberValue(attrs.median_duration_ms, NaN);
        if (pubKey && Number.isFinite(duration) && duration >= 0) {
          durationsByPubKey[pubKey] = Math.round(duration);
          const existing = successesByPubKey.get(pubKey);
          if (existing && existing.median_duration_ms == null) {
            existing.median_duration_ms = Math.round(duration);
          }
        }
        continue;
      }

      if (type === 'tss_keygen_success') {
        const attrs = readCometEventAttrs(event);
        const pubKey = String(attrs.pubkey || attrs.pub_key || '').trim();
        if (!pubKey) continue;
        const keygenHeight = Math.max(0, intValue(attrs.height, 0)) || txHeight;
        if (floorHeight > 0 && keygenHeight > 0 && keygenHeight < floorHeight) continue;
        if (floorHeight > 0 && keygenHeight === 0 && txHeight > 0 && txHeight < floorHeight) continue;

        const members = splitCsvUnique(attrs.members);
        const existing = successesByPubKey.get(pubKey);
        const medianDuration = durationsByPubKey[pubKey] ?? existing?.median_duration_ms ?? null;
        if (!existing || (txHeight > 0 && (existing.tx_height === 0 || txHeight < existing.tx_height))) {
          successesByPubKey.set(pubKey, {
            pub_key: pubKey,
            height: keygenHeight,
            tx_height: txHeight || keygenHeight,
            tx_id: txId || existing?.tx_id || '',
            members: members.length > 0 ? members : (existing?.members || []),
            median_duration_ms: medianDuration
          });
        } else {
          if (existing.members.length === 0 && members.length > 0) existing.members = members;
          if (existing.median_duration_ms == null && medianDuration != null) {
            existing.median_duration_ms = medianDuration;
          }
        }
        continue;
      }

      if (type === 'tss_keygen_failure') {
        const attrs = readCometEventAttrs(event);
        const keygenHeight = Math.max(0, intValue(attrs.height, 0)) || txHeight;
        if (floorHeight > 0 && keygenHeight > 0 && keygenHeight < floorHeight) continue;
        if (floorHeight > 0 && keygenHeight === 0 && txHeight > 0 && txHeight < floorHeight) continue;

        const reason = String(attrs.reason || '').trim();
        const round = String(attrs.round || '').trim();
        const isUnicast = String(attrs.is_unicast || '').trim().toLowerCase() === 'true';
        const blame = splitCsvUnique(attrs.blame);
        const dedupKey = `${txId || txHeight}:${keygenHeight}:${round}:${reason}:${blame.join(',')}`;
        if (!failuresByKey.has(dedupKey)) {
          failuresByKey.set(dedupKey, {
            height: keygenHeight,
            tx_height: txHeight || keygenHeight,
            tx_id: txId,
            round,
            reason,
            is_unicast: isUnicast,
            blame
          });
        }
        continue;
      }

      if (type === 'security') {
        if (floorHeight > 0 && txHeight > 0 && txHeight < floorHeight) continue;
        const attrs = readCometEventAttrs(event);
        const text = Object.values(attrs).join(' ').toLowerCase();
        if (text.includes('init') && text.includes('chain')) {
          chainMismatchDetected = true;
        }
      }
    }
  }

  // Attach any tss_keygen durations discovered after tss_keygen_success in the stream.
  for (const entry of successesByPubKey.values()) {
    if (entry.median_duration_ms == null && durationsByPubKey[entry.pub_key] !== undefined) {
      entry.median_duration_ms = durationsByPubKey[entry.pub_key];
    }
  }

  const successes = [...successesByPubKey.values()].sort((left, right) => (
    (left.tx_height - right.tx_height) || left.pub_key.localeCompare(right.pub_key)
  ));
  const failures = [...failuresByKey.values()].sort((left, right) => (
    (right.height - left.height)
    || (right.tx_height - left.tx_height)
    || left.tx_id.localeCompare(right.tx_id)
  ));

  return {
    successes,
    failures,
    durationsByPubKey,
    chainMismatchDetected
  };
}

const KEYGEN_CEREMONY_WINDOW_BLOCKS = 12;
const STALE_MIGRATE_SIGNING_MULTIPLIER = 10;
const MAX_ACTIVE_MIGRATE_ITEMS = 12;

/**
 * Exact ThorNode `types.HasSuperMajority` minimum signer count (`ceil(2n / 3)`).
 *
 * @param {number} total
 * @returns {number}
 */
export function hasSuperMajorityCount(total) {
  const n = Math.max(0, intValue(total, 0));
  if (n <= 0) return 0;
  const min = Math.floor((n * 2) / 3);
  return (n * 2) % 3 > 0 ? min + 1 : min;
}

/**
 * Encode the ThorNode KVStore key `keygen//{height}` as hex for CometBFT
 * `/abci_query?path="store/thorchain/key"&data=0x...`.
 *
 * @param {number} height
 * @returns {string}
 */
export function encodeKeygenStoreKeyHex(height) {
  const h = Math.max(0, intValue(height, 0));
  if (h <= 0) return '';
  const text = `keygen//${h}`;
  let hex = '';
  for (let i = 0; i < text.length; i += 1) {
    hex += text.charCodeAt(i).toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Encode the ThorNode KVStore key `txout//{height}` as hex for CometBFT
 * `/abci_query?path="store/thorchain/key"&data=0x...`.
 *
 * @param {number} height
 * @returns {string}
 */
export function encodeTxOutStoreKeyHex(height) {
  const h = Math.max(0, intValue(height, 0));
  if (h <= 0) return '';
  const text = `txout//${h}`;
  let hex = '';
  for (let i = 0; i < text.length; i += 1) {
    hex += text.charCodeAt(i).toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Encode the ThorNode KVStore key `observed_tx_in//{txId}` as hex for CometBFT
 * `/abci_query?path="store/thorchain/key"&data=0x...`.
 *
 * @param {string} txId
 * @returns {string}
 */
export function encodeObservedTxInStoreKeyHex(txId) {
  const normalized = String(txId || '').trim().toUpperCase();
  if (!normalized || /^0+$/.test(normalized)) return '';
  const text = `observed_tx_in//${normalized}`;
  let hex = '';
  for (let i = 0; i < text.length; i += 1) {
    hex += text.charCodeAt(i).toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Decode a `types.ObservedTxVoter` protobuf from CometBFT `/abci_query`
 * (`observed_tx_in//{txId}`), raw base64, Uint8Array, or pass through an
 * already-decoded summary object.
 *
 * In ThorNode (`handler_observed_tx_helpers.go`), `updated_vault = true`
 * (protobuf field 8) is set atomically when `vault.AddFunds(tx.Tx.Coins)`
 * credits the destination ActiveVault for an inbound MIGRATE transaction.
 *
 * @param {any} input
 * @returns {{ tx_id: string, exists: boolean, updated_vault: boolean, reverted: boolean, height: number, finalised_height: number } | null}
 */
export function decodeObservedTxInAbciResponse(input) {
  if (!input) return null;

  if (
    typeof input === 'object'
    && !(input instanceof Uint8Array)
    && typeof input.updated_vault === 'boolean'
    && typeof input.exists === 'boolean'
  ) {
    return {
      tx_id: String(input.tx_id || '').trim().toUpperCase(),
      exists: Boolean(input.exists),
      updated_vault: Boolean(input.updated_vault),
      reverted: Boolean(input.reverted),
      height: Math.max(0, intValue(input.height, 0)),
      finalised_height: Math.max(0, intValue(input.finalised_height, 0))
    };
  }

  let rawBytes = null;
  if (input instanceof Uint8Array) {
    rawBytes = input;
  } else if (typeof input === 'string') {
    rawBytes = base64ToUint8Array(input);
  } else if (typeof input === 'object') {
    const abciResp = input?.result?.response ?? input?.response ?? input;
    if (abciResp && typeof abciResp === 'object') {
      const code = intValue(abciResp.code, 0);
      if (code !== 0) return null;
      const valB64 = abciResp.value;
      if (valB64 === null || valB64 === undefined || valB64 === '') {
        return {
          tx_id: '',
          exists: false,
          updated_vault: false,
          reverted: false,
          height: 0,
          finalised_height: 0
        };
      }
      if (typeof valB64 === 'string') {
        rawBytes = base64ToUint8Array(valB64);
      }
    }
  }

  if (!rawBytes || rawBytes.length === 0) {
    return {
      tx_id: '',
      exists: false,
      updated_vault: false,
      reverted: false,
      height: 0,
      finalised_height: 0
    };
  }

  let txId = '';
  let height = 0;
  let finalisedHeight = 0;
  let updatedVault = false;
  let reverted = false;

  iterProtoFields(rawBytes, (fieldNumber, wireType, val) => {
    if (fieldNumber === 1 && wireType === 2 && val instanceof Uint8Array) {
      txId = bytesToUtf8(val).trim().toUpperCase();
    } else if (fieldNumber === 3 && wireType === 0) {
      height = Math.max(0, intValue(val, 0));
    } else if (fieldNumber === 7 && wireType === 0) {
      finalisedHeight = Math.max(0, intValue(val, 0));
    } else if (fieldNumber === 8 && wireType === 0) {
      updatedVault = Boolean(val);
    } else if (fieldNumber === 9 && wireType === 0) {
      reverted = Boolean(val);
    }
  });

  return {
    tx_id: txId,
    exists: true,
    updated_vault: updatedVault,
    reverted,
    height,
    finalised_height: finalisedHeight
  };
}

function base64ToUint8Array(base64) {
  if (typeof base64 !== 'string' || !base64.trim()) return null;
  try {
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(base64, 'base64');
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    if (typeof atob === 'function') {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    }
  } catch {
    return null;
  }
  return null;
}

const utf8Decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;

function bytesToUtf8(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return '';
  if (utf8Decoder) return utf8Decoder.decode(bytes);
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('utf8');
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

function readProtoVarint(bytes, start) {
  let result = 0n;
  let shift = 0n;
  let pos = start;
  while (pos < bytes.length && shift <= 63n) {
    const byte = bytes[pos];
    pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return [Number(result), pos];
    }
    shift += 7n;
  }
  return [Number(result), bytes.length];
}

function iterProtoFields(bytes, onField) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return;
  let pos = 0;
  while (pos < bytes.length) {
    const [tag, p1] = readProtoVarint(bytes, pos);
    pos = p1;
    if (tag <= 0) break;
    const fieldNumber = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      const [val, p2] = readProtoVarint(bytes, pos);
      pos = p2;
      onField(fieldNumber, wireType, val);
    } else if (wireType === 2) {
      const [len, p2] = readProtoVarint(bytes, pos);
      pos = p2;
      if (len < 0 || pos + len > bytes.length) break;
      const slice = bytes.subarray(pos, pos + len);
      pos += len;
      onField(fieldNumber, wireType, slice);
    } else if (wireType === 1) {
      if (pos + 8 > bytes.length) break;
      pos += 8;
    } else if (wireType === 5) {
      if (pos + 4 > bytes.length) break;
      pos += 4;
    } else {
      break;
    }
  }
}

/**
 * Decode a `types.TxOut` protobuf from CometBFT `/abci_query` (`txout//{height}`),
 * raw base64, Uint8Array, or pass through an already-decoded summary object.
 * Extracts MIGRATE txout counts (observed vs unobserved), per-chain breakdown,
 * and broadcast (non-pruned) MIGRATE items with their out_hash/coin/vault routing
 * so callers can verify inbound vault credit (`observed_tx_in//{out_hash}`).
 *
 * @param {any} input
 * @returns {{ height: number, total_migrates: number, observed_migrates: number, unobserved_migrates: number, pruned_migrates: number, by_chain: Array<{ chain: string, count: number }>, migrates: Array<{ chain: string, asset: string, amount: string, to_address: string, vault_pub_key: string, out_hash: string, memo: string, round_height: number }> } | null}
 */
export function decodeTxOutAbciResponse(input) {
  if (!input) return null;

  if (
    typeof input === 'object'
    && !(input instanceof Uint8Array)
    && input.total_migrates != null
    && Array.isArray(input.by_chain)
  ) {
    const height = Math.max(0, intValue(input.height, 0));
    const total = Math.max(0, intValue(input.total_migrates, 0));
    const observed = Math.max(0, intValue(input.observed_migrates, 0));
    const unobserved = Math.max(0, intValue(input.unobserved_migrates, 0));
    const pruned = Math.max(0, intValue(input.pruned_migrates, 0));
    const byChain = input.by_chain
      .map((entry) => ({
        chain: String(entry?.chain || '').trim().toUpperCase(),
        count: Math.max(0, intValue(entry?.count, 0))
      }))
      .filter((entry) => entry.chain && entry.count > 0)
      .sort((a, b) => (b.count - a.count) || a.chain.localeCompare(b.chain));
    const migrates = Array.isArray(input.migrates)
      ? input.migrates
        .map((item) => {
          const outHash = String(item?.out_hash || '').trim().toUpperCase();
          if (!outHash || /^0+$/.test(outHash)) return null;
          const chain = String(item?.chain || '').trim().toUpperCase();
          const asset = String(item?.asset || '').trim().toUpperCase();
          const amount = String(item?.amount ?? '0').trim();
          if (!chain || !asset || positiveAmount(amount) <= 0) return null;
          return {
            chain,
            asset,
            amount,
            to_address: String(item?.to_address || '').trim(),
            vault_pub_key: String(item?.vault_pub_key || '').trim(),
            out_hash: outHash,
            memo: String(item?.memo || '').trim(),
            round_height: Math.max(0, intValue(item?.round_height, height))
          };
        })
        .filter(Boolean)
      : [];
    return height > 0 ? {
      height,
      total_migrates: total,
      observed_migrates: observed,
      unobserved_migrates: unobserved,
      pruned_migrates: pruned,
      by_chain: byChain,
      migrates
    } : null;
  }

  let rawBytes = null;
  if (input instanceof Uint8Array) {
    rawBytes = input;
  } else if (typeof input === 'string') {
    rawBytes = base64ToUint8Array(input);
  } else if (typeof input === 'object') {
    const valB64 = input?.result?.response?.value ?? input?.response?.value ?? input?.value;
    if (typeof valB64 === 'string' && valB64.trim()) {
      rawBytes = base64ToUint8Array(valB64);
    }
  }
  if (!rawBytes || rawBytes.length === 0) return null;

  let height = 0;
  let totalMigrates = 0;
  let observedMigrates = 0;
  let unobservedMigrates = 0;
  let prunedMigrates = 0;
  /** @type {Map<string, number>} */
  const unobservedByChain = new Map();
  /** @type {Array<{ chain: string, asset: string, amount: string, to_address: string, vault_pub_key: string, out_hash: string, memo: string, round_height: number }>} */
  const broadcastMigrates = [];

  iterProtoFields(rawBytes, (fieldNumber, wireType, val) => {
    if (fieldNumber === 1 && wireType === 0) {
      height = Math.max(0, intValue(val, 0));
    } else if (fieldNumber === 2 && wireType === 2 && val instanceof Uint8Array) {
      let chain = '';
      let toAddress = '';
      let vaultPubKey = '';
      let coinAssetChain = '';
      let coinAssetSymbol = '';
      let coinAssetTicker = '';
      let coinAmount = '';
      let memo = '';
      let outHash = '';
      iterProtoFields(val, (itemField, itemWire, itemVal) => {
        if (itemWire !== 2 || !(itemVal instanceof Uint8Array)) return;
        if (itemField === 1) chain = bytesToUtf8(itemVal).trim().toUpperCase();
        else if (itemField === 2) toAddress = bytesToUtf8(itemVal).trim();
        else if (itemField === 3) vaultPubKey = bytesToUtf8(itemVal).trim();
        else if (itemField === 4) {
          iterProtoFields(itemVal, (coinField, coinWire, coinVal) => {
            if (coinWire !== 2 || !(coinVal instanceof Uint8Array)) return;
            if (coinField === 1) {
              iterProtoFields(coinVal, (assetField, assetWire, assetVal) => {
                if (assetWire !== 2 || !(assetVal instanceof Uint8Array)) return;
                if (assetField === 1) coinAssetChain = bytesToUtf8(assetVal).trim().toUpperCase();
                else if (assetField === 2) coinAssetSymbol = bytesToUtf8(assetVal).trim().toUpperCase();
                else if (assetField === 3) coinAssetTicker = bytesToUtf8(assetVal).trim().toUpperCase();
              });
            } else if (coinField === 2) {
              coinAmount = bytesToUtf8(coinVal).trim();
            }
          });
        } else if (itemField === 5) memo = bytesToUtf8(itemVal).trim();
        else if (itemField === 9) outHash = bytesToUtf8(itemVal).trim().toUpperCase();
      });
      if (!memo.toUpperCase().startsWith('MIGRATE:')) return;
      totalMigrates += 1;
      if (outHash) {
        observedMigrates += 1;
        if (/^0+$/.test(outHash)) {
          prunedMigrates += 1;
        } else {
          const assetChainPart = coinAssetChain || chain;
          const assetSymPart = coinAssetSymbol || coinAssetTicker;
          const asset = assetChainPart && assetSymPart ? `${assetChainPart}.${assetSymPart}` : '';
          if (chain && asset && positiveAmount(coinAmount) > 0) {
            broadcastMigrates.push({
              chain,
              asset,
              amount: coinAmount,
              to_address: toAddress,
              vault_pub_key: vaultPubKey,
              out_hash: outHash,
              memo,
              round_height: 0
            });
          }
        }
      } else {
        unobservedMigrates += 1;
        if (chain) {
          unobservedByChain.set(chain, (unobservedByChain.get(chain) || 0) + 1);
        }
      }
    }
  });

  if (height <= 0 && totalMigrates <= 0) return null;
  for (const item of broadcastMigrates) {
    item.round_height = height;
  }
  const byChain = [...unobservedByChain.entries()]
    .map(([chain, count]) => ({ chain, count }))
    .sort((a, b) => (b.count - a.count) || a.chain.localeCompare(b.chain));

  return {
    height,
    total_migrates: totalMigrates,
    observed_migrates: observedMigrates,
    unobserved_migrates: unobservedMigrates,
    pruned_migrates: prunedMigrates,
    by_chain: byChain,
    migrates: broadcastMigrates
  };
}

/**
 * Decode a `types.KeygenBlock` protobuf from CometBFT `/abci_query`, raw base64,
 * Uint8Array, or pass through an already-decoded `{ height, keygens }` object.
 *
 * @param {any} input
 * @returns {{ height: number, keygens: Array<{ id: string, type: number, family: 'asgard' | 'xmr', members: string[] }> } | null}
 */
export function decodeKeygenBlockAbciResponse(input) {
  if (!input) return null;

  // Already normalized / pre-decoded object (e.g. unit tests or dev previews).
  if (typeof input === 'object' && !(input instanceof Uint8Array) && Array.isArray(input.keygens)) {
    const height = Math.max(0, intValue(input.height, 0));
    const keygens = input.keygens
      .map((entry) => {
        const type = intValue(entry?.type, entry?.family === 'xmr' ? 2 : 1);
        const members = [...new Set(
          (Array.isArray(entry?.members) ? entry.members : [])
            .map((m) => String(m || '').trim())
            .filter(Boolean)
        )];
        return {
          id: String(entry?.id || '').trim(),
          type,
          family: type === 2 ? 'xmr' : 'asgard',
          members
        };
      })
      .filter((entry) => entry.members.length > 0);
    return height > 0 && keygens.length > 0 ? { height, keygens } : null;
  }

  let rawBytes = null;
  if (input instanceof Uint8Array) {
    rawBytes = input;
  } else if (typeof input === 'string') {
    rawBytes = base64ToUint8Array(input);
  } else if (typeof input === 'object') {
    const valB64 = input?.result?.response?.value ?? input?.response?.value ?? input?.value;
    if (typeof valB64 === 'string' && valB64.trim()) {
      rawBytes = base64ToUint8Array(valB64);
    }
  }

  if (!rawBytes || rawBytes.length === 0) return null;

  let height = 0;
  /** @type {Array<{ id: string, type: number, family: 'asgard' | 'xmr', members: string[] }>} */
  const keygens = [];
  iterProtoFields(rawBytes, (field, wire, value) => {
    if (field === 1 && wire === 0) {
      height = Math.max(0, intValue(value, 0));
      return;
    }
    if (field === 4 && wire === 2) {
      let id = '';
      let type = 1;
      const members = [];
      iterProtoFields(value, (kf, kw, kv) => {
        if (kf === 1 && kw === 2) id = bytesToUtf8(kv).trim();
        else if (kf === 2 && kw === 0) type = intValue(kv, 1);
        else if (kf === 3 && kw === 2) {
          const member = bytesToUtf8(kv).trim();
          if (member) members.push(member);
        }
      });
      if (members.length > 0) {
        keygens.push({
          id,
          type,
          family: type === 2 ? 'xmr' : 'asgard',
          members: [...new Set(members)]
        });
      }
    }
  });

  if (height <= 0 || keygens.length === 0) return null;
  return { height, keygens };
}

function decodeMsgTssPoolBytes(msgBytes) {
  let id = '';
  let poolPubKey = '';
  let poolPubKeyEddsa = '';
  let poolPubKeyFrost = '';
  let keygenType = 1;
  let height = 0;
  let keygenTimeMs = 0;
  const pubKeys = [];
  const chains = [];
  /** @type {Array<{ fail_reason: string, round: string, is_unicast: boolean, blame_pubkeys: string[] }>} */
  const blames = [];

  iterProtoFields(msgBytes, (field, wire, value) => {
    if (field === 1 && wire === 2) id = bytesToUtf8(value).trim();
    else if (field === 2 && wire === 2) poolPubKey = bytesToUtf8(value).trim();
    else if (field === 3 && wire === 0) keygenType = intValue(value, 1);
    else if (field === 4 && wire === 2) {
      const pk = bytesToUtf8(value).trim();
      if (pk) pubKeys.push(pk);
    } else if (field === 5 && wire === 0) {
      height = Math.max(0, intValue(value, 0));
    } else if (field === 6 && wire === 2) {
      let failReason = '';
      let isUnicast = false;
      let round = '';
      const blamePubkeys = [];
      iterProtoFields(value, (bf, bw, bv) => {
        if (bf === 1 && bw === 2) failReason = bytesToUtf8(bv).trim();
        else if (bf === 2 && bw === 0) isUnicast = Boolean(bv);
        else if (bf === 3 && bw === 2) {
          iterProtoFields(bv, (nf, nw, nv) => {
            if (nf === 1 && nw === 2) {
              const bpk = bytesToUtf8(nv).trim();
              if (bpk) blamePubkeys.push(bpk);
            }
          });
        } else if (bf === 4 && bw === 2) {
          round = bytesToUtf8(bv).trim();
        }
      });
      if (failReason || blamePubkeys.length > 0 || round) {
        blames.push({
          fail_reason: failReason,
          round,
          is_unicast: isUnicast,
          blame_pubkeys: [...new Set(blamePubkeys)]
        });
      }
    } else if (field === 7 && wire === 2) {
      const chain = bytesToUtf8(value).trim().toUpperCase();
      if (chain) chains.push(chain);
    } else if (field === 9 && wire === 0) {
      keygenTimeMs = Math.max(0, intValue(value, 0));
    } else if (field === 12 && wire === 2) {
      poolPubKeyEddsa = bytesToUtf8(value).trim();
    } else if (field === 15 && wire === 2) {
      poolPubKeyFrost = bytesToUtf8(value).trim();
    }
  });

  if (height <= 0 || pubKeys.length === 0) return null;
  const family = keygenType === 2 || Boolean(poolPubKeyFrost) ? 'xmr' : 'asgard';
  return {
    id,
    pool_pub_key: poolPubKey,
    pool_pub_key_eddsa: poolPubKeyEddsa,
    pool_pub_key_frost: poolPubKeyFrost,
    keygen_type: keygenType,
    family,
    pub_keys: [...new Set(pubKeys)],
    height,
    chains: [...new Set(chains)],
    keygen_time_ms: keygenTimeMs > 0 ? keygenTimeMs : null,
    is_success: Boolean(poolPubKey || poolPubKeyFrost) && blames.length === 0,
    blames
  };
}

function extractMsgTssPoolFromCosmosTxBytes(txBytes) {
  const messages = [];
  iterProtoFields(txBytes, (field, wire, bodyBytes) => {
    if (field !== 1 || wire !== 2) return;
    iterProtoFields(bodyBytes, (bf, bw, anyBytes) => {
      if (bf !== 1 || bw !== 2) return;
      let typeUrl = '';
      let msgValue = null;
      iterProtoFields(anyBytes, (af, aw, av) => {
        if (af === 1 && aw === 2) typeUrl = bytesToUtf8(av).trim();
        else if (af === 2 && aw === 2) msgValue = av;
      });
      if ((typeUrl === '/types.MsgTssPool' || typeUrl.endsWith('.MsgTssPool')) && msgValue) {
        const decoded = decodeMsgTssPoolBytes(msgValue);
        if (decoded) messages.push(decoded);
      }
    });
  });
  return messages;
}

/**
 * Parse CometBFT `/tx_search` results for `message.action='/types.MsgTssPool'`
 * (or pre-decoded vote arrays) into compact per-signer vote records.
 *
 * Only accepted transactions (`tx_result.code === 0`) count toward THORNode
 * `TssVoter` consensus.
 *
 * @param {any} txsInput
 * @param {number} [attemptHeight=0]
 * @returns {Array<{
 *   id: string,
 *   pool_pub_key: string,
 *   pool_pub_key_frost: string,
 *   keygen_type: number,
 *   family: 'asgard' | 'xmr',
 *   pub_keys: string[],
 *   height: number,
 *   tx_height: number,
 *   tx_id: string,
 *   signer: string,
 *   chains: string[],
 *   keygen_time_ms: number | null,
 *   is_success: boolean,
 *   blames: Array<{ fail_reason: string, round: string, is_unicast: boolean, blame_pubkeys: string[] }>
 * }>}
 */
export function parseMsgTssPoolTxSearchResults(txsInput, attemptHeight = 0) {
  const targetHeight = Math.max(0, intValue(attemptHeight, 0));
  const rawList = extractTxList(txsInput);
  const out = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;

    // Pre-decoded vote object passthrough (unit tests / dev previews).
    if (Array.isArray(item.pub_keys) && typeof item.signer === 'string' && !item.tx) {
      const msgHeight = Math.max(0, intValue(item.height, 0));
      if (targetHeight > 0 && msgHeight !== targetHeight) continue;
      const poolPubKey = String(item.pool_pub_key || '').trim();
      const poolPubKeyFrost = String(item.pool_pub_key_frost || '').trim();
      const blames = Array.isArray(item.blames) ? item.blames.map((b) => ({
        fail_reason: String(b?.fail_reason || b?.reason || '').trim(),
        round: String(b?.round || '').trim(),
        is_unicast: Boolean(b?.is_unicast),
        blame_pubkeys: Array.isArray(b?.blame_pubkeys)
          ? b.blame_pubkeys.map((pk) => String(pk || '').trim()).filter(Boolean)
          : (Array.isArray(b?.blame_nodes)
            ? b.blame_nodes.map((pk) => String(pk || '').trim()).filter(Boolean)
            : [])
      })) : [];
      const keygenType = intValue(item.keygen_type, item.family === 'xmr' ? 2 : 1);
      /** @type {'asgard' | 'xmr'} */
      const family = keygenType === 2 || Boolean(poolPubKeyFrost) ? 'xmr' : 'asgard';
      out.push({
        id: String(item.id || '').trim(),
        pool_pub_key: poolPubKey,
        pool_pub_key_frost: poolPubKeyFrost,
        keygen_type: keygenType,
        family,
        pub_keys: [...new Set(item.pub_keys.map((pk) => String(pk || '').trim()).filter(Boolean))],
        height: msgHeight,
        tx_height: Math.max(0, intValue(item.tx_height, msgHeight)),
        tx_id: String(item.tx_id || '').trim(),
        signer: String(item.signer || '').trim(),
        chains: [...new Set((Array.isArray(item.chains) ? item.chains : []).map((c) => String(c || '').trim().toUpperCase()).filter(Boolean))],
        keygen_time_ms: item.keygen_time_ms != null && Number.isFinite(Number(item.keygen_time_ms)) ? Math.round(Number(item.keygen_time_ms)) : null,
        is_success: item.is_success !== undefined ? Boolean(item.is_success) : (Boolean(poolPubKey || poolPubKeyFrost) && blames.length === 0),
        blames
      });
      continue;
    }

    const txResult = item.tx_result || item;
    if (intValue(txResult?.code, 0) !== 0) continue;
    const txBytes = typeof item.tx === 'string'
      ? base64ToUint8Array(item.tx)
      : (item.tx instanceof Uint8Array ? item.tx : null);
    if (!txBytes) continue;

    const txHeight = Math.max(0, intValue(item.height, 0));
    const txId = String(item.hash || item.txhash || '').trim();
    const events = Array.isArray(txResult?.events) ? txResult.events : [];

    // Extract per-msg_index senders from message events (with fallback to first message.sender).
    /** @type {string[]} */
    const senders = [];
    for (const event of events) {
      if (String(event?.type || '').trim() !== 'message') continue;
      const attrs = readCometEventAttrs(event);
      if (attrs.action === '/types.MsgTssPool' || attrs.module === 'MsgTssPool') {
        if (attrs.sender) senders.push(attrs.sender);
      } else if (attrs.sender && senders.length === 0) {
        senders.push(attrs.sender);
      }
    }

    const decodedMsgs = extractMsgTssPoolFromCosmosTxBytes(txBytes);
    decodedMsgs.forEach((decoded, idx) => {
      if (targetHeight > 0 && decoded.height !== targetHeight) return;
      const signer = senders[idx] || senders[0] || '';
      out.push({
        id: decoded.id,
        pool_pub_key: decoded.pool_pub_key,
        pool_pub_key_frost: decoded.pool_pub_key_frost,
        keygen_type: decoded.keygen_type,
        family: decoded.family,
        pub_keys: decoded.pub_keys,
        height: decoded.height,
        tx_height: txHeight || decoded.height,
        tx_id: txId,
        signer,
        chains: decoded.chains,
        keygen_time_ms: decoded.keygen_time_ms,
        is_success: decoded.is_success,
        blames: decoded.blames
      });
    });
  }

  return out;
}

/**
 * Compute exact Bifrost retry schedule matching `bifrost/signer/keygen_retry.go:prepareKeygenRetry`.
 *
 * Retries fire at `+interval, +2*interval, ...` while `offset <= validityBlocks - interval`.
 * Example (`ChurnRetryInterval=720`, `validity=719`, `KeygenRetryInterval=100`):
 * `R0` at `+0`, `R1..R6` at `+100..+600`, final retry at `+600` (no `+700` retry; blame broadcasts
 * on-chain if `R6` fails).
 */
function computeBifrostRetrySchedule({
  keygenHeight,
  currentHeight,
  validityBlocks,
  retryIntervalBlocks,
  anchorTimeMs,
  secondsPerBlock
}) {
  const elapsedBlocks = keygenHeight > 0 && currentHeight > 0
    ? Math.max(0, currentHeight - keygenHeight)
    : 0;
  if (retryIntervalBlocks <= 0 || keygenHeight <= 0) {
    return {
      retryRound: 0,
      maxRetryRounds: 0,
      nextKeygenRetryHeight: null,
      blocksUntilKeygenRetry: null,
      keygenRetryEtaMs: 0,
      blocksSinceRetryStart: elapsedBlocks,
      inCeremonyWindow: elapsedBlocks <= KEYGEN_CEREMONY_WINDOW_BLOCKS,
      finalRetryHeight: null,
      blocksUntilFinalRetry: null,
      finalRetryEtaMs: 0,
      isFinalRetryRound: false
    };
  }

  const maxRetryRounds = validityBlocks >= retryIntervalBlocks
    ? Math.max(0, Math.floor((validityBlocks - retryIntervalBlocks) / retryIntervalBlocks))
    : 0;
  const rawRound = Math.floor(elapsedBlocks / retryIntervalBlocks);
  const retryRound = maxRetryRounds > 0 ? Math.min(maxRetryRounds, rawRound) : 0;
  const currentRoundStartOffset = retryRound * retryIntervalBlocks;
  const blocksSinceRetryStart = Math.max(0, elapsedBlocks - currentRoundStartOffset);
  const inCeremonyWindow = blocksSinceRetryStart <= KEYGEN_CEREMONY_WINDOW_BLOCKS;
  const isFinalRetryRound = maxRetryRounds > 0 && retryRound >= maxRetryRounds;

  let nextKeygenRetryHeight = null;
  let blocksUntilKeygenRetry = null;
  if (retryRound < maxRetryRounds) {
    const candidateNext = keygenHeight + (retryRound + 1) * retryIntervalBlocks;
    nextKeygenRetryHeight = candidateNext;
    blocksUntilKeygenRetry = currentHeight > 0
      ? Math.max(0, candidateNext - currentHeight)
      : retryIntervalBlocks;
  }

  const finalRetryHeight = maxRetryRounds > 0
    ? keygenHeight + (maxRetryRounds * retryIntervalBlocks)
    : null;
  const blocksUntilFinalRetry = finalRetryHeight != null && currentHeight > 0
    ? Math.max(0, finalRetryHeight - currentHeight)
    : (finalRetryHeight != null ? maxRetryRounds * retryIntervalBlocks : null);

  const retryCountdown = nextKeygenRetryHeight != null
    ? estimateTargetHeightCountdown({
      targetHeight: nextKeygenRetryHeight,
      currentHeight,
      anchorTimeMs,
      secondsPerBlock
    })
    : null;
  const finalRetryCountdown = finalRetryHeight != null
    ? estimateTargetHeightCountdown({
      targetHeight: finalRetryHeight,
      currentHeight,
      anchorTimeMs,
      secondsPerBlock
    })
    : null;

  return {
    retryRound,
    maxRetryRounds,
    nextKeygenRetryHeight,
    blocksUntilKeygenRetry,
    keygenRetryEtaMs: retryCountdown?.etaMs || 0,
    blocksSinceRetryStart,
    inCeremonyWindow,
    finalRetryHeight,
    blocksUntilFinalRetry,
    finalRetryEtaMs: finalRetryCountdown?.etaMs || 0,
    isFinalRetryRound
  };
}

function medianOf(values) {
  const nums = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? Math.round(nums[mid]) : Math.round((nums[mid - 1] + nums[mid]) / 2);
}

function suffixSortKey(shortOrAddress) {
  const cleaned = String(shortOrAddress || '').replace(/^\./, '').trim().toLowerCase();
  return cleaned.length > 4 ? cleaned.slice(-4) : cleaned;
}

function computeMajorityActiveVersion(nodes = []) {
  const counts = new Map();
  for (const node of nodes) {
    if (node?.status !== 'Active') continue;
    const version = String(node?.version || '').trim();
    if (!version) continue;
    counts.set(version, (counts.get(version) || 0) + 1);
  }
  let bestVersion = '';
  let bestCount = 0;
  for (const [version, count] of counts.entries()) {
    if (count > bestCount || (count === bestCount && version.localeCompare(bestVersion) > 0)) {
      bestVersion = version;
      bestCount = count;
    }
  }
  return bestVersion;
}

function resolveMemberSetIds(keys, nodesByPubKey, nodesByAddress) {
  const set = new Set();
  for (const raw of Array.isArray(keys) ? keys : []) {
    const key = String(raw || '').trim().toLowerCase();
    if (!key) continue;
    const node = nodesByPubKey.get(key) || nodesByAddress.get(key);
    if (node?.node_address) {
      set.add(String(node.node_address).trim().toLowerCase());
    } else {
      set.add(key);
    }
  }
  return set;
}

function setOverlapRatio(leftSet, rightSet) {
  if (!leftSet || !rightSet || leftSet.size === 0 || rightSet.size === 0) return 0;
  let shared = 0;
  for (const item of leftSet) {
    if (rightSet.has(item)) shared += 1;
  }
  return shared / Math.max(leftSet.size, rightSet.size);
}

export function isXmrMonovault(vault) {
  if (!vault || typeof vault !== 'object') return false;
  if (String(vault.pub_key_frost || '').trim()) return true;
  const chains = (Array.isArray(vault.chains) ? vault.chains : [])
    .map((chain) => String(chain || '').trim().toUpperCase())
    .filter(Boolean);
  const nonThor = chains.filter((chain) => chain !== 'THOR');
  return nonThor.length > 0 && nonThor.every((chain) => chain === 'XMR');
}

function findMaxAbleToLeave(activeCount) {
  if (activeCount <= BFT_MIN_VALIDATORS) return 0;
  const minSupermajority = Math.floor((activeCount * 2) / 3) + 1;
  return Math.max(0, Math.min(activeCount - minSupermajority, activeCount - BFT_MIN_VALIDATORS));
}

function leavingPriority(reason) {
  if (reason === 'forced') return 0;
  if (reason === 'requested') return 1;
  return 2;
}

/**
 * Compute expected entering/leaving validators and target Asgard / XMR vault
 * counts for a churn attempt, strictly treating `nodes[].leave_height` as
 * `LeaveScore` (uint64) and honoring ThorNode's BFT `findMaxAbleToLeave` cap.
 */
export function computeChurnAttemptCandidates(nodes = [], config = {}, activeVaults = []) {
  const effectiveConfig = {
    asgardSize: Math.max(1, intValue(config?.asgardSize, DEFAULT_CHURN_CONFIG.asgardSize)),
    desiredValidatorSet: Math.max(0, intValue(config?.desiredValidatorSet, DEFAULT_CHURN_CONFIG.desiredValidatorSet)),
    numberOfNewNodesPerChurn: Math.max(
      0,
      intValue(config?.numberOfNewNodesPerChurn, DEFAULT_CHURN_CONFIG.numberOfNewNodesPerChurn)
    )
  };
  const nodeList = Array.isArray(nodes) ? nodes : [];
  const activeNodes = nodeList.filter((node) => node?.status === 'Active');
  const readyNodes = nodeList.filter((node) => node?.status === 'Ready');
  const activeCount = activeNodes.length;

  const leavingCandidates = activeNodes
    .map((node) => {
      const forced = node?.forced_to_leave === true;
      const requested = node?.requested_to_leave === true;
      // THORNode /thorchain/nodes exposes LeaveScore (uint64) in `leave_height`.
      const leaveScore = Math.max(0, intValue(node?.leave_height, 0));
      if (!forced && !requested && leaveScore <= 0) return null;
      const reason = forced ? 'forced' : (requested ? 'requested' : 'score');
      const address = String(node?.node_address || '').trim();
      return {
        address,
        short: shortSuffix(address),
        reason,
        leave_score: leaveScore,
        bond_rune: round2(numberValue(node?.total_bond ?? node?.bond, 0) / E8)
      };
    })
    .filter((entry) => entry && entry.address)
    .sort((left, right) => (
      (leavingPriority(left.reason) - leavingPriority(right.reason))
      || (right.leave_score - left.leave_score)
      || left.address.localeCompare(right.address)
    ));

  const maxAbleToLeave = findMaxAbleToLeave(activeCount);
  const toRemove = Math.min(leavingCandidates.length, maxAbleToLeave);
  const leaving = leavingCandidates.slice(0, toRemove);
  const leavingAddresses = new Set(leaving.map((entry) => entry.address.toLowerCase()));

  const sortedReady = readyNodes
    .map((node) => {
      const address = String(node?.node_address || '').trim();
      if (!address) return null;
      return {
        address,
        short: shortSuffix(address),
        status: 'Ready',
        status_since: Math.max(0, intValue(node?.status_since, 0)),
        bond_rune: round2(numberValue(node?.total_bond ?? node?.bond, 0) / E8),
        pub_key: String(node?.pub_key_set?.secp256k1 || '').trim()
      };
    })
    .filter(Boolean)
    .sort((left, right) => (
      (right.bond_rune - left.bond_rune)
      || left.address.localeCompare(right.address)
    ));

  const openSlots = effectiveConfig.desiredValidatorSet > 0
    ? Math.max(0, effectiveConfig.desiredValidatorSet - (activeCount - toRemove))
    : sortedReady.length;
  const enteringCount = Math.min(
    sortedReady.length,
    toRemove + effectiveConfig.numberOfNewNodesPerChurn,
    openSlots
  );
  const entering = sortedReady.slice(0, enteringCount);

  const continuingActive = activeNodes
    .filter((node) => {
      const address = String(node?.node_address || '').trim();
      return address && !leavingAddresses.has(address.toLowerCase());
    })
    .map((node) => {
      const address = String(node?.node_address || '').trim();
      return {
        address,
        short: shortSuffix(address),
        status: 'Active',
        pub_key: String(node?.pub_key_set?.secp256k1 || '').trim()
      };
    });

  const targetCount = Math.max(0, activeCount - toRemove + entering.length);
  const expectedRegularVaults = targetCount > 0
    ? Math.ceil(targetCount / effectiveConfig.asgardSize)
    : 0;
  const strictActiveVaults = (Array.isArray(activeVaults) ? activeVaults : [])
    .filter((vault) => vault?.status === 'ActiveVault');
  const expectedXmrVault = strictActiveVaults.some(isXmrMonovault);
  const expectedVaults = expectedRegularVaults + (expectedXmrVault ? 1 : 0);

  return {
    activeCount,
    targetCount,
    maxAbleToLeave,
    toRemove,
    enteringCount: entering.length,
    entering,
    leaving,
    continuingActive,
    expectedRegularVaults,
    expectedXmrVault,
    expectedVaults
  };
}

function buildPricingTable(pools = [], network = {}) {
  const runeUsd = numberValue(network?.rune_price_in_tor, 0) / E8;
  const byAsset = new Map();

  if (runeUsd > 0) {
    byAsset.set('THOR.RUNE', { usdPerUnit: runeUsd, weightPerUnit: 1 });
  } else {
    byAsset.set('THOR.RUNE', { usdPerUnit: 0, weightPerUnit: 1 });
  }

  for (const pool of Array.isArray(pools) ? pools : []) {
    const asset = String(pool?.asset || '').trim().toUpperCase();
    if (!asset) continue;
    const balanceRune = numberValue(pool?.balance_rune, 0);
    const balanceAsset = numberValue(pool?.balance_asset, 0);
    const runePerAsset = balanceRune > 0 && balanceAsset > 0 ? balanceRune / balanceAsset : 0;
    const torUsd = numberValue(pool?.asset_tor_price, 0) / E8;
    const usdPerUnit = torUsd > 0 ? torUsd : (runePerAsset > 0 && runeUsd > 0 ? runePerAsset * runeUsd : 0);
    const weightPerUnit = runePerAsset > 0
      ? runePerAsset
      : (usdPerUnit > 0 && runeUsd > 0 ? usdPerUnit / runeUsd : usdPerUnit);
    byAsset.set(asset, { usdPerUnit, weightPerUnit });
  }

  return { runeUsd, byAsset };
}

function assetChain(asset) {
  const text = String(asset || '').trim().toUpperCase();
  if (!text) return '';
  const dotIdx = text.indexOf('.');
  if (dotIdx > 0) return text.slice(0, dotIdx);
  const slashIdx = text.indexOf('/');
  if (slashIdx > 0) return text.slice(0, slashIdx);
  return text;
}

function positiveAmount(rawAmount) {
  const numeric = numberValue(rawAmount, 0);
  return numeric > 0 ? numeric : 0;
}

function isCoinSubDust(coin, pricing) {
  const amount = positiveAmount(coin?.amount);
  if (amount <= 0) return true;
  const asset = String(coin?.asset || '').trim().toUpperCase();
  const chain = assetChain(asset);
  const dustThreshold = CHAIN_DUST_THRESHOLD_E8[chain] ?? 10_000;
  if (dustThreshold > 0 && amount <= dustThreshold) {
    return true;
  }
  const price = pricing.byAsset.get(asset);
  if (price && price.usdPerUnit > 0) {
    const usdValue = (amount / E8) * price.usdPerUnit;
    if (usdValue < SUB_DUST_USD_THRESHOLD && amount <= SUB_DUST_MAX_AMOUNT_E8) {
      return true;
    }
  }
  return false;
}

function resolveSigningHaltedChains(mimirByKey, currentHeight, vaultChains = []) {
  const globalHalted = isMimirFlagActive(mimirByKey.get('HALTSIGNING'), currentHeight);
  const chainSet = new Set();

  for (const chain of vaultChains) {
    const normalized = String(chain || '').trim().toUpperCase();
    if (normalized && normalized !== 'THOR') chainSet.add(normalized);
  }
  for (const [key, value] of mimirByKey.entries()) {
    const match = key.match(/^HALTSIGNING([A-Z0-9]+)$/);
    if (match && isMimirFlagActive(value, currentHeight)) {
      chainSet.add(match[1]);
    }
  }

  const halted = [];
  for (const chain of [...chainSet].sort((left, right) => left.localeCompare(right))) {
    if (globalHalted || isMimirFlagActive(mimirByKey.get(`HALTSIGNING${chain}`), currentHeight)) {
      halted.push(chain);
    }
  }
  if (globalHalted && halted.length === 0) {
    halted.push('GLOBAL');
  }
  return { globalHalted, chains: halted };
}

function normalizeOriginVaultMap(originVaultsInput, previousPayload) {
  /** @type {Map<string, { pub_key: string, status_since: number, coins: Array<{ asset: string, amount: string }> }>} */
  const map = new Map();

  const ingest = (source) => {
    if (!source || typeof source !== 'object') return;
    if (Array.isArray(source)) {
      for (const entry of source) {
        const pubKey = String(entry?.pub_key || '').trim();
        const statusSince = Math.max(0, intValue(entry?.status_since, 0));
        if (!pubKey || !Array.isArray(entry?.coins)) continue;
        const normalized = {
          pub_key: pubKey,
          status_since: statusSince,
          coins: entry.coins
            .filter((coin) => coin && coin.asset && positiveAmount(coin.amount) > 0)
            .map((coin) => ({ asset: String(coin.asset).trim(), amount: String(coin.amount) }))
        };
        if (statusSince > 0) map.set(`${pubKey}:${statusSince}`, normalized);
        map.set(pubKey, normalized);
      }
      return;
    }

    for (const [key, entry] of Object.entries(source)) {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.coins)) continue;
      const pubKey = String(entry.pub_key || key.split(':')[0] || '').trim();
      const statusSince = Math.max(0, intValue(entry.status_since ?? key.split(':')[1], 0));
      if (!pubKey) continue;
      const normalized = {
        pub_key: pubKey,
        status_since: statusSince,
        coins: entry.coins
          .filter((coin) => coin && coin.asset && positiveAmount(coin.amount) > 0)
          .map((coin) => ({ asset: String(coin.asset).trim(), amount: String(coin.amount) }))
      };
      if (statusSince > 0) map.set(`${pubKey}:${statusSince}`, normalized);
      map.set(pubKey, normalized);
    }
  };

  // Load previous cached origin_vaults first, then let explicit originVaults override.
  ingest(previousPayload?.origin_vaults);
  ingest(originVaultsInput);
  return map;
}

function dedupeWarnings(warnings = []) {
  const seen = new Set();
  const out = [];
  for (const item of warnings) {
    const text = String(item || '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function pluralize(count, singular, plural = `${singular}s`) {
  return count === 1 ? singular : plural;
}

function buildKeygenSteps({
  substage,
  completedVaults,
  expectedVaults,
  pendingVaults,
  retryRound,
  chainMismatchWarning,
  enteringCount,
  leavingCount,
  configuredRounds
}) {
  const keygenStatus = substage === 'KEYGEN_BLAMED'
    ? 'err'
    : (substage === 'KEYGEN_RETRYING' || chainMismatchWarning ? 'warn' : 'active');
  const vaultWord = pluralize(expectedVaults, 'vault');
  const keygenSummary = substage === 'KEYGEN_BLAMED'
    ? `Blamed · ${completedVaults}/${expectedVaults} ${vaultWord}`
    : `${completedVaults}/${expectedVaults} ${vaultWord}${pendingVaults > 0 && substage === 'KEYGEN_RETRYING' ? ` · retry #${retryRound}` : ''}`;

  return [
    {
      id: 'keygen',
      index: '01',
      label: 'KEYGEN',
      status: keygenStatus,
      summary: keygenSummary
    },
    {
      id: 'rotation',
      index: '02',
      label: 'ROTATION',
      status: 'pending',
      summary: `+${enteringCount} / -${leavingCount} validators`
    },
    {
      id: 'migration',
      index: '03',
      label: 'MIGRATION',
      status: 'pending',
      summary: `${configuredRounds} ${pluralize(configuredRounds, 'round')}`
    }
  ];
}

function buildMigrationSteps({
  substage,
  activeVaultCount,
  rotationHeight,
  enteringCount,
  leavingCount,
  currentRound,
  progressPct,
  hasSigningHaltOnRetiring,
  hasStalledChain
}) {
  const migrationStatus = hasSigningHaltOnRetiring || substage === 'MIGRATING_PAUSED'
    ? 'err'
    : (substage === 'MIGRATING_GAS_HOLD' || hasStalledChain ? 'warn' : 'active');
  const migrationSummary = substage === 'MIGRATING_PAUSED'
    ? 'Paused (interval=0)'
    : substage === 'MIGRATING_CONFIRMING'
      ? `Confirming · ${progressPct.toFixed(1)}%`
      : `R${currentRound} · ${progressPct.toFixed(1)}%`;

  return [
    {
      id: 'keygen',
      index: '01',
      label: 'KEYGEN',
      status: 'done',
      summary: `${activeVaultCount} ${pluralize(activeVaultCount, 'vault')} active`
    },
    {
      id: 'rotation',
      index: '02',
      label: 'ROTATION',
      status: 'done',
      summary: rotationHeight > 0
        ? `#${rotationHeight.toLocaleString('en-US')} · +${enteringCount}/-${leavingCount}`
        : `+${enteringCount}/-${leavingCount}`
    },
    {
      id: 'migration',
      index: '03',
      label: 'MIGRATION',
      status: migrationStatus,
      summary: migrationSummary
    }
  ];
}

function computeMigrationSubstage({
  intervalBlocks,
  currentRound,
  configuredRounds,
  allSubDust,
  hasGasHold,
  confirmingOnly = false
}) {
  if (confirmingOnly) return 'MIGRATING_CONFIRMING';
  if (intervalBlocks <= 0) return 'MIGRATING_PAUSED';
  if (currentRound > configuredRounds + 1 || allSubDust) return 'MIGRATING_DUST_CLEANUP';
  if (currentRound === configuredRounds + 1) return 'MIGRATING_GAS_SWEEP';
  if (currentRound === configuredRounds && hasGasHold) return 'MIGRATING_GAS_HOLD';
  return 'MIGRATING_ROUNDS';
}

function resolveValiditySpan(churnRetryInterval, hasXmrKeygen, secondsPerBlock) {
  if (churnRetryInterval <= 0) return 0;
  if (hasXmrKeygen) {
    return Math.max(churnRetryInterval, Math.ceil(XMR_MIN_VALIDITY_SECONDS / secondsPerBlock));
  }
  return churnRetryInterval;
}

function buildVaultVoteAndMemberSummary({
  memberKeys,
  matchedVotes,
  matchedFailure,
  nodesByPubKey,
  nodesByAddress,
  majorityActiveVersion,
  currentHeight,
  hasTssVotesQueried
}) {
  const memberAddresses = [];
  const seenAddr = new Set();
  for (const raw of Array.isArray(memberKeys) ? memberKeys : []) {
    const key = String(raw || '').trim();
    if (!key) continue;
    const lower = key.toLowerCase();
    const node = nodesByPubKey.get(lower) || nodesByAddress.get(lower) || null;
    const address = String(node?.node_address || key).trim();
    const addrLower = address.toLowerCase();
    if (seenAddr.has(addrLower)) continue;
    seenAddr.add(addrLower);
    memberAddresses.push({ address, addrLower, node, rawKey: key });
  }

  const memberCount = memberAddresses.length;
  const quorumNeeded = hasSuperMajorityCount(memberCount);

  // Deduplicate votes per (voterId, signer) just like ThorNode TssVoter.Sign().
  const seenVoterSigner = new Set();
  const successGroups = new Map();
  const blameGroups = new Map();
  const signerVoteByAddr = new Map();
  const allSigners = new Set();
  const successSigners = new Set();
  const blameSigners = new Set();
  let minChains = null;
  let maxChains = null;

  for (const vote of Array.isArray(matchedVotes) ? matchedVotes : []) {
    const signerRaw = String(vote?.signer || '').trim();
    const signerLower = signerRaw.toLowerCase();
    const voterId = String(vote?.id || '').trim() || `${vote?.pool_pub_key || 'blame'}:${vote?.tx_height || 0}`;
    if (signerLower) {
      const dedupKey = `${voterId}:${signerLower}`;
      if (seenVoterSigner.has(dedupKey)) continue;
      seenVoterSigner.add(dedupKey);
      allSigners.add(signerLower);
    }

    const declaredChains = Array.isArray(vote?.chains) ? vote.chains.length : 0;
    if (declaredChains > 0) {
      minChains = minChains == null ? declaredChains : Math.min(minChains, declaredChains);
      maxChains = maxChains == null ? declaredChains : Math.max(maxChains, declaredChains);
    }

    if (vote?.is_success) {
      if (signerLower) successSigners.add(signerLower);
      const candidateKey = String(vote.pool_pub_key || vote.pool_pub_key_frost || '').trim();
      const groupKey = candidateKey || voterId;
      if (!successGroups.has(groupKey)) {
        successGroups.set(groupKey, {
          pool_pub_key: candidateKey,
          short_key: candidateKey ? shortSuffix(candidateKey) : '',
          signers: new Set(),
          times: [],
          first_height: vote.tx_height || 0,
          last_height: vote.tx_height || 0
        });
      }
      const group = successGroups.get(groupKey);
      if (signerLower) group.signers.add(signerLower);
      if (vote.keygen_time_ms > 0) group.times.push(vote.keygen_time_ms);
      if (vote.tx_height > 0) {
        group.first_height = group.first_height > 0 ? Math.min(group.first_height, vote.tx_height) : vote.tx_height;
        group.last_height = Math.max(group.last_height, vote.tx_height);
      }
      if (signerLower) {
        signerVoteByAddr.set(signerLower, {
          vote: 'success',
          vote_height: vote.tx_height || null,
          keygen_time_ms: vote.keygen_time_ms ?? null,
          declared_chains_count: declaredChains > 0 ? declaredChains : null
        });
      }
    } else {
      if (signerLower) blameSigners.add(signerLower);
      const primaryBlame = Array.isArray(vote?.blames) && vote.blames.length > 0 ? vote.blames[0] : null;
      const blamedAddrs = [];
      const seenBlamed = new Set();
      for (const bl of Array.isArray(vote?.blames) ? vote.blames : []) {
        for (const pk of Array.isArray(bl?.blame_pubkeys) ? bl.blame_pubkeys : []) {
          const pkLower = String(pk || '').trim().toLowerCase();
          if (!pkLower) continue;
          const bNode = nodesByPubKey.get(pkLower) || nodesByAddress.get(pkLower) || null;
          const bAddr = String(bNode?.node_address || pk).trim();
          const bLower = bAddr.toLowerCase();
          if (seenBlamed.has(bLower)) continue;
          seenBlamed.add(bLower);
          blamedAddrs.push({
            address: bAddr,
            short: shortSuffix(bAddr),
            status: bNode?.status || 'Unknown'
          });
        }
      }
      const groupKey = voterId;
      if (!blameGroups.has(groupKey)) {
        blameGroups.set(groupKey, {
          id: voterId,
          reason: primaryBlame?.fail_reason || '',
          round: primaryBlame?.round || '',
          is_unicast: Boolean(primaryBlame?.is_unicast),
          blamed_nodes: blamedAddrs,
          signers: new Set(),
          first_height: vote.tx_height || 0,
          last_height: vote.tx_height || 0
        });
      }
      const group = blameGroups.get(groupKey);
      if (signerLower) group.signers.add(signerLower);
      if (vote.tx_height > 0) {
        group.first_height = group.first_height > 0 ? Math.min(group.first_height, vote.tx_height) : vote.tx_height;
        group.last_height = Math.max(group.last_height, vote.tx_height);
      }
      if (signerLower && !signerVoteByAddr.has(signerLower)) {
        signerVoteByAddr.set(signerLower, {
          vote: 'blame',
          vote_height: vote.tx_height || null,
          keygen_time_ms: vote.keygen_time_ms ?? null,
          declared_chains_count: declaredChains > 0 ? declaredChains : null
        });
      }
    }
  }

  const sortedSuccessGroups = [...successGroups.values()].sort((a, b) => (
    (b.signers.size - a.signers.size) || (a.first_height - b.first_height)
  ));
  const sortedBlameGroups = [...blameGroups.values()].sort((a, b) => (
    (b.signers.size - a.signers.size) || (b.last_height - a.last_height)
  ));

  const leadingSuccess = sortedSuccessGroups[0] || null;
  const leadingBlameRaw = sortedBlameGroups[0] || null;
  const leadingBlame = leadingBlameRaw
    ? {
      id: leadingBlameRaw.id,
      reason: leadingBlameRaw.reason,
      round: leadingBlameRaw.round,
      is_unicast: leadingBlameRaw.is_unicast,
      vote_count: leadingBlameRaw.signers.size,
      quorum_needed: quorumNeeded,
      reached_consensus: quorumNeeded > 0 && leadingBlameRaw.signers.size >= quorumNeeded,
      blamed_nodes: leadingBlameRaw.blamed_nodes,
      first_height: leadingBlameRaw.first_height,
      last_height: leadingBlameRaw.last_height
    }
    : null;

  const minorityBlameVotes = sortedBlameGroups
    .slice(1)
    .reduce((sum, g) => sum + g.signers.size, 0);

  const blamedAddrSet = new Set();
  for (const b of Array.isArray(matchedFailure?.blamed_nodes) ? matchedFailure.blamed_nodes : []) {
    if (b?.address) blamedAddrSet.add(String(b.address).trim().toLowerCase());
  }
  for (const b of leadingBlame?.blamed_nodes || []) {
    if (b?.address) blamedAddrSet.add(String(b.address).trim().toLowerCase());
  }

  let readyCount = 0;
  let outdatedVersionCount = 0;
  let jailedCount = 0;
  let preflightStandbyCount = 0;

  const members = memberAddresses
    .map(({ address, addrLower, node, rawKey }) => {
      const status = String(node?.status || 'Unknown');
      if (status === 'Ready') readyCount += 1;
      const version = String(node?.version || '').trim();
      const versionMismatch = Boolean(majorityActiveVersion && version && version !== majorityActiveVersion);
      if (versionMismatch) outdatedVersionCount += 1;
      const jailRelease = Math.max(0, intValue(node?.jail?.release_height, 0));
      const jailed = Boolean(currentHeight > 0 && jailRelease > currentHeight);
      if (jailed) jailedCount += 1;
      const preflightStatus = String(node?.preflight_status?.status || '').trim();
      const preflightReason = String(node?.preflight_status?.reason || '').trim();
      if (preflightStatus && preflightStatus !== 'Ready') preflightStandbyCount += 1;
      const observeChainsCount = Array.isArray(node?.observe_chains) ? node.observe_chains.length : null;
      const voteInfo = signerVoteByAddr.get(addrLower) || null;
      const short = shortSuffix(address);
      const isBlamed = blamedAddrSet.has(addrLower) || blamedAddrSet.has(rawKey.toLowerCase());

      return {
        address,
        short,
        status,
        version,
        version_mismatch: versionMismatch,
        preflight_status: preflightStatus,
        preflight_reason: preflightReason,
        jailed,
        observe_chains_count: observeChainsCount,
        vote: voteInfo ? voteInfo.vote : 'none',
        vote_height: voteInfo ? voteInfo.vote_height : null,
        keygen_time_ms: voteInfo ? voteInfo.keygen_time_ms : null,
        declared_chains_count: voteInfo ? voteInfo.declared_chains_count : null,
        is_blamed: isBlamed
      };
    })
    .sort((left, right) => (
      suffixSortKey(left.short || left.address).localeCompare(suffixSortKey(right.short || right.address), 'en')
      || left.address.localeCompare(right.address, 'en')
    ));

  const votesSummary = (hasTssVotesQueried || allSigners.size > 0 || memberCount > 0)
    ? {
      quorum_needed: quorumNeeded,
      total_signers: allSigners.size,
      success_votes: leadingSuccess ? leadingSuccess.signers.size : 0,
      success_total_votes: successSigners.size,
      success_candidate_key: leadingSuccess?.pool_pub_key || '',
      success_candidate_short: leadingSuccess?.short_key || '',
      blame_votes: leadingBlame ? leadingBlame.vote_count : 0,
      blame_total_votes: blameSigners.size,
      leading_blame: leadingBlame,
      minority_blame_votes: minorityBlameVotes,
      silent_count: Math.max(0, memberCount - allSigners.size),
      min_chains: minChains,
      max_chains: maxChains,
      median_time_ms: leadingSuccess ? medianOf(leadingSuccess.times) : null
    }
    : null;

  return {
    member_count: memberCount,
    members,
    ready_count: readyCount,
    outdated_version_count: outdatedVersionCount,
    jailed_count: jailedCount,
    preflight_standby_count: preflightStandbyCount,
    votes: votesSummary
  };
}

/**
 * Pure normalized Live Churn Tracker model builder shared across backend read
 * models, frontend direct dev fallback, dev preview scenarios, and unit tests.
 */
export function buildChurnTrackerModel(input = {}) {
  const currentHeight = Math.max(0, intValue(input.height, 0));
  const anchorTimeMs = resolveAnchorTimeMs(input.asOf, input.nowMs);
  const asOf = toIsoTimestamp(input.asOf, anchorTimeMs);
  const network = input.network && typeof input.network === 'object' ? input.network : {};
  const mimir = input.mimir && typeof input.mimir === 'object' ? input.mimir : {};
  const constants = input.constants && typeof input.constants === 'object' ? input.constants : {};
  const config = resolveChurnConfig(mimir, constants);
  const mimirByKey = buildMimirMap(mimir);

  const networkBlockTimeSec = numberValue(network.block_time_ms, 0) > 0
    ? numberValue(network.block_time_ms, 0) / 1_000
    : 0;
  const secondsPerBlock = clampSecondsPerBlock(
    numberValue(input.secondsPerBlock, 0) || networkBlockTimeSec || DEFAULT_THORCHAIN_BLOCK_TIME_SECONDS
  );

  // TRAP #3: `/thorchain/vaults/asgard` includes deficit-bearing InactiveVaults.
  // Always filter strictly on status === 'ActiveVault' and status === 'RetiringVault'.
  const allVaults = Array.isArray(input.vaults) ? input.vaults : [];
  const activeVaults = allVaults.filter((vault) => vault?.status === 'ActiveVault');
  const retiringVaults = allVaults.filter((vault) => vault?.status === 'RetiringVault');

  const nodes = Array.isArray(input.nodes) ? input.nodes : [];
  const activeNodes = nodes.filter((node) => node?.status === 'Active');
  const readyNodes = nodes.filter((node) => node?.status === 'Ready');
  const nodesByAddress = new Map();
  const nodesByPubKey = new Map();
  for (const node of nodes) {
    const address = String(node?.node_address || '').trim();
    if (address) nodesByAddress.set(address.toLowerCase(), node);
    const secp = String(node?.pub_key_set?.secp256k1 || '').trim();
    if (secp) nodesByPubKey.set(secp.toLowerCase(), node);
    const ed = String(node?.pub_key_set?.ed25519 || '').trim();
    if (ed) nodesByPubKey.set(ed.toLowerCase(), node);
  }
  const majorityActiveVersion = computeMajorityActiveVersion(nodes);

  // Per ThorNode helpers.go:1867: lastChurnHeight = max(activeVault.status_since).
  const activeVaultMaxSince = Math.max(
    0,
    ...activeVaults.map((vault) => Math.max(0, intValue(vault?.status_since, 0)))
  );
  const lastChurnHeight = activeVaultMaxSince
    || Math.max(0, ...activeNodes.map((node) => Math.max(0, intValue(node?.status_since, 0))))
    || Math.max(0, intValue(input.lastChurnHeight, 0));

  const nextChurnHeight = lastChurnHeight > 0 && config.churnInterval > 0
    ? lastChurnHeight + config.churnInterval
    : 0;
  const haltChurning = isMimirFlagActive(mimirByKey.get('HALTCHURNING'), currentHeight);

  const txSearch = input.txSearch && typeof input.txSearch === 'object'
    ? input.txSearch
    : (input.txSearchTxs
      ? parseTssKeygenTxSearchResults(input.txSearchTxs, lastChurnHeight > 0 ? lastChurnHeight + 1 : 0)
      : { successes: [], failures: [], durationsByPubKey: {}, chainMismatchDetected: false });

  const successesByPubKey = new Map();
  for (const entry of Array.isArray(txSearch.successes) ? txSearch.successes : []) {
    const pubKey = String(entry?.pub_key || entry?.pubkey || '').trim();
    if (!pubKey) continue;
    const eventHeight = Math.max(0, intValue(entry?.height, 0));
    if (lastChurnHeight > 0 && eventHeight > 0 && eventHeight <= lastChurnHeight) continue;
    successesByPubKey.set(pubKey, entry);
  }

  const recentFailures = (Array.isArray(txSearch.failures) ? txSearch.failures : [])
    .filter((entry) => {
      const eventHeight = Math.max(0, intValue(entry?.height, 0));
      const txHeight = Math.max(0, intValue(entry?.tx_height, 0));
      const effectiveHeight = eventHeight || txHeight;
      if (lastChurnHeight > 0 && effectiveHeight > 0 && effectiveHeight <= lastChurnHeight) return false;
      return effectiveHeight > 0;
    });

  // Evaluate Ready nodes for an active keygen attempt.
  const eligibleReadyNodes = readyNodes.filter((node) => {
    const since = Math.max(0, intValue(node?.status_since, 0));
    return lastChurnHeight <= 0 || since === 0 || since > lastChurnHeight;
  });
  const readyKeygenHeight = eligibleReadyNodes.length > 0
    ? Math.max(0, ...eligibleReadyNodes.map((node) => Math.max(0, intValue(node?.status_since, 0))))
    : 0;

  // Normalize verified /thorchain/vault/{pubkey} InitVaults (TRAP #2: omitted by /vaults/asgard).
  const rawInitVaults = Array.isArray(input.initVaults) ? input.initVaults : [];
  const normalizedInitVaults = rawInitVaults
    .filter((vault) => vault && vault.status === 'InitVault' && String(vault.pub_key || '').trim())
    .map((vault) => {
      const pubKey = String(vault.pub_key).trim();
      const txMatch = successesByPubKey.get(pubKey);
      const txKeygenHeight = Math.max(0, intValue(txMatch?.height, 0));
      const explicitKeygenHeight = Math.max(0, intValue(vault.keygen_height, 0));
      const blockHeight = Math.max(0, intValue(vault.block_height, 0))
        || Math.max(0, intValue(txMatch?.tx_height, 0))
        || txKeygenHeight
        || explicitKeygenHeight
        || readyKeygenHeight;
      const attemptHeight = txKeygenHeight
        || explicitKeygenHeight
        || (readyKeygenHeight > 0 && blockHeight >= readyKeygenHeight ? readyKeygenHeight : blockHeight);
      const chains = [...new Set(
        (Array.isArray(vault.chains) ? vault.chains : [])
          .map((chain) => String(chain || '').trim().toUpperCase())
          .filter(Boolean)
      )];
      const membership = Array.isArray(vault.membership)
        ? vault.membership.map((member) => String(member || '').trim()).filter(Boolean)
        : [];
      const txMembers = Array.isArray(txMatch?.members) ? txMatch.members : [];
      const memberCount = membership.length || txMembers.length;
      const rawDuration = vault.median_duration_ms
        ?? txMatch?.median_duration_ms
        ?? txSearch.durationsByPubKey?.[pubKey];
      const medianDurationMs = rawDuration !== null && rawDuration !== undefined && Number.isFinite(Number(rawDuration))
        ? Math.round(Number(rawDuration))
        : null;
      const isXmr = isXmrMonovault(vault);

      return {
        pub_key: pubKey,
        short_key: shortSuffix(pubKey),
        family: isXmr ? 'xmr' : 'asgard',
        status: 'InitVault',
        block_height: blockHeight,
        keygen_height: attemptHeight,
        member_count: memberCount,
        membership,
        tx_members: txMembers,
        chains,
        median_duration_ms: medianDurationMs,
        is_xmr: isXmr
      };
    })
    .filter((vault) => {
      const checkHeight = vault.keygen_height || vault.block_height;
      if (lastChurnHeight > 0 && checkHeight > 0 && checkHeight <= lastChurnHeight) return false;
      return true;
    });

  // Determine validity window for candidate keygen signals so orphaned InitVaults
  // or abandoned attempts do not stick the tracker open.
  const anyXmrCandidate = normalizedInitVaults.some((vault) => vault.is_xmr)
    || activeVaults.some(isXmrMonovault);
  const checkValidity = (attemptHeight, hasXmr = anyXmrCandidate) => {
    if (attemptHeight <= 0) return false;
    const span = resolveValiditySpan(config.churnRetryInterval, hasXmr, secondsPerBlock);
    if (span <= 0) return true;
    if (currentHeight <= 0) return true;
    return (currentHeight - attemptHeight) < span;
  };

  const decodedKeygenBlock = input.keygenBlock
    ? decodeKeygenBlockAbciResponse(input.keygenBlock)
    : null;
  const hasTssVotesInput = input.tssPoolVotes !== undefined || input.tssPoolTxs !== undefined;
  const rawTssPoolVotes = input.tssPoolVotes !== undefined
    ? parseMsgTssPoolTxSearchResults(input.tssPoolVotes, 0)
    : (input.tssPoolTxs !== undefined
      ? parseMsgTssPoolTxSearchResults(input.tssPoolTxs, 0)
      : []);

  const validInitVaults = normalizedInitVaults.filter((vault) => (
    checkValidity(vault.keygen_height, vault.is_xmr || anyXmrCandidate)
  ));
  const hasValidReadyNodes = eligibleReadyNodes.length > 0 && (
    readyKeygenHeight <= 0 || checkValidity(readyKeygenHeight, anyXmrCandidate)
  );
  const validFailures = !haltChurning
    ? recentFailures.filter((failure) => checkValidity(failure.height || failure.tx_height, anyXmrCandidate))
    : [];
  const hasValidKeygenBlock = Boolean(
    decodedKeygenBlock
    && decodedKeygenBlock.keygens.length > 0
    && (lastChurnHeight <= 0 || decodedKeygenBlock.height > lastChurnHeight)
    && checkValidity(decodedKeygenBlock.height, anyXmrCandidate)
  );

  const hasActiveKeygen = hasValidReadyNodes
    || validInitVaults.length > 0
    || validFailures.length > 0
    || hasValidKeygenBlock;

  // Determine whether migration is active:
  // - RetiringVaults exist or network.vaults_migrating is true, OR
  // - Broadcast MIGRATE outbounds have left retiring vaults but have NOT yet been
  //   credited on the new ActiveVaults (ObservedTxInVoter.updated_vault !== true).
  const rawUncreditedInput = Array.isArray(input.uncreditedMigrates) ? input.uncreditedMigrates : [];
  const hasUncreditedMigratesInput = rawUncreditedInput.some((item) => {
    const hash = String(item?.out_hash || '').trim().toUpperCase();
    const amt = positiveAmount(item?.amount_e8 ?? item?.amount);
    return Boolean(hash) && !/^0+$/.test(hash) && amt > 0;
  });
  const pricing = buildPricingTable(input.pools, network);
  const retiringHasSubstantialFunds = retiringVaults.some((vault) => {
    const coins = (Array.isArray(vault?.coins) ? vault.coins : []).filter((c) => positiveAmount(c?.amount) > 0);
    return coins.some((coin) => !isCoinSubDust(coin, pricing));
  }) || hasUncreditedMigratesInput;
  const isMigrating = network?.vaults_migrating === true
    || retiringVaults.length > 0
    || hasUncreditedMigratesInput;

  // Priority:
  // - If a brand-new keygen started while only sub-dust retiring remainders exist,
  //   show the active KEYGEN attempt (with a note about pending sub-dust cleanup).
  // - Otherwise MIGRATING takes precedence while retiring vaults are draining.
  const showMigration = isMigrating && !(hasActiveKeygen && !retiringHasSubstantialFunds);
  const showKeygen = !showMigration && hasActiveKeygen;

  if (!showMigration && !showKeygen) {
    return {
      schema_version: CHURN_TRACKER_SCHEMA_VERSION,
      active: false,
      stage: 'IDLE',
      substage: null,
      height: currentHeight,
      last_churn_height: lastChurnHeight,
      next_churn_height: nextChurnHeight,
      halt_churning: haltChurning,
      as_of: asOf
    };
  }

  const allVaultChains = [
    ...activeVaults.flatMap((v) => Array.isArray(v?.chains) ? v.chains : []),
    ...retiringVaults.flatMap((v) => Array.isArray(v?.chains) ? v.chains : []),
    ...validInitVaults.flatMap((v) => Array.isArray(v?.chains) ? v.chains : [])
  ];
  const signingHaltInfo = resolveSigningHaltedChains(mimirByKey, currentHeight, allVaultChains);
  const baseWarnings = Array.isArray(input.warnings) ? [...input.warnings] : [];

  // =========================================================================
  // STAGE 1: KEYGEN
  // =========================================================================
  if (showKeygen) {
    const latestValidInitHeight = validInitVaults.length > 0
      ? Math.max(...validInitVaults.map((v) => v.keygen_height))
      : 0;
    const latestValidFailureHeight = validFailures.length > 0
      ? Math.max(...validFailures.map((f) => f.height || f.tx_height))
      : 0;
    const keygenBlockHeight = hasValidKeygenBlock ? decodedKeygenBlock.height : 0;
    const keygenHeight = Math.max(
      hasValidReadyNodes ? readyKeygenHeight : 0,
      latestValidInitHeight,
      latestValidFailureHeight,
      keygenBlockHeight
    ) || currentHeight;

    const attemptInitVaults = validInitVaults
      .filter((vault) => vault.keygen_height === keygenHeight || (
        vault.keygen_height === 0 && vault.block_height >= keygenHeight
      ))
      .sort((left, right) => (
        (left.block_height - right.block_height) || left.pub_key.localeCompare(right.pub_key)
      ));

    const candidates = computeChurnAttemptCandidates(nodes, config, activeVaults);
    const regularInitVaults = attemptInitVaults.filter((vault) => !vault.is_xmr);
    const xmrInitVaults = attemptInitVaults.filter((vault) => vault.is_xmr);

    const attemptTssVotes = rawTssPoolVotes.filter((vote) => (
      vote.height === keygenHeight || (vote.height === 0 && vote.tx_height >= keygenHeight)
    ));
    const hasXmrTssVotes = attemptTssVotes.some((vote) => vote.family === 'xmr');

    // Filter scheduled KeygenBlock vaults (Bifrost skips XMR monovault when ENABLEMONOVAULTKEYGEN <= 0).
    const activeKeygenBlock = hasValidKeygenBlock && decodedKeygenBlock.height === keygenHeight
      ? decodedKeygenBlock
      : null;
    const scheduledRegularVaults = activeKeygenBlock
      ? activeKeygenBlock.keygens.filter((kg) => kg.family === 'asgard')
      : [];
    const includeXmrFromKeygenBlock = Boolean(
      activeKeygenBlock?.keygens.some((kg) => kg.family === 'xmr')
      && (config.enableMonovaultKeygen > 0 || candidates.expectedXmrVault || xmrInitVaults.length > 0 || hasXmrTssVotes)
    );
    const scheduledXmrVaults = includeXmrFromKeygenBlock
      ? activeKeygenBlock.keygens.filter((kg) => kg.family === 'xmr')
      : [];
    const scheduledVaults = [...scheduledRegularVaults, ...scheduledXmrVaults];

    const expectedRegularVaults = scheduledRegularVaults.length > 0
      ? Math.max(scheduledRegularVaults.length, regularInitVaults.length)
      : Math.max(candidates.expectedRegularVaults, regularInitVaults.length);
    const expectedXmrVault = Boolean(
      scheduledXmrVaults.length > 0 || candidates.expectedXmrVault || xmrInitVaults.length > 0
    );
    const expectedVaults = expectedRegularVaults + (expectedXmrVault ? 1 : 0);
    const completedVaults = regularInitVaults.length + xmrInitVaults.length;
    const pendingRegularVaults = Math.max(0, expectedRegularVaults - regularInitVaults.length);
    const pendingXmrVaults = expectedXmrVault ? Math.max(0, 1 - xmrInitVaults.length) : 0;
    const pendingVaults = pendingRegularVaults + pendingXmrVaults;

    const hasXmrKeygen = expectedXmrVault;
    const validitySpan = resolveValiditySpan(config.churnRetryInterval, hasXmrKeygen, secondsPerBlock);
    const validityBlocks = validitySpan > 0 ? validitySpan - 1 : 0;
    const expiryHeight = validitySpan > 0 ? keygenHeight + validityBlocks : keygenHeight;
    const nextChurnRetryHeight = validitySpan > 0 ? keygenHeight + validitySpan : 0;
    const elapsedBlocks = Math.max(0, currentHeight - keygenHeight);
    const blocksUntilExpiry = validitySpan > 0 && currentHeight > 0
      ? Math.max(0, expiryHeight - currentHeight)
      : 0;

    const retryIntervalBlocks = config.keygenRetryInterval;
    const retrySchedule = computeBifrostRetrySchedule({
      keygenHeight,
      currentHeight,
      validityBlocks,
      retryIntervalBlocks,
      anchorTimeMs,
      secondsPerBlock
    });
    const {
      retryRound,
      maxRetryRounds,
      nextKeygenRetryHeight,
      blocksUntilKeygenRetry,
      keygenRetryEtaMs,
      blocksSinceRetryStart,
      inCeremonyWindow,
      finalRetryHeight,
      blocksUntilFinalRetry,
      finalRetryEtaMs,
      isFinalRetryRound
    } = retrySchedule;

    // InitVault chain-set mismatch detection (only compare within regular Asgard family).
    let chainMismatchWarning = Boolean(
      txSearch.chainMismatchDetected
      || (Array.isArray(input.chainMismatchEvents) ? input.chainMismatchEvents.length > 0 : input.chainMismatchEvents)
    );
    if (!chainMismatchWarning && regularInitVaults.length >= 2) {
      const signatures = new Set(
        regularInitVaults
          .filter((vault) => vault.chains.length > 0)
          .map((vault) => [...vault.chains].sort().join(','))
      );
      if (signatures.size > 1) {
        chainMismatchWarning = true;
      }
    }

    // Build member membership set from finalized regular InitVaults (both pubkeys & addresses).
    const regularMemberIds = new Set();
    for (const vault of regularInitVaults) {
      for (const pubKey of vault.membership) regularMemberIds.add(pubKey.toLowerCase());
      for (const addr of vault.tx_members) regularMemberIds.add(addr.toLowerCase());
    }
    const xmrMemberIds = new Set();
    for (const vault of xmrInitVaults) {
      for (const pubKey of vault.membership) xmrMemberIds.add(pubKey.toLowerCase());
      for (const addr of vault.tx_members) xmrMemberIds.add(addr.toLowerCase());
    }
    const useXmrMembershipForMissing = pendingRegularVaults === 0 && pendingXmrVaults > 0;
    const checkMemberSet = useXmrMembershipForMissing ? xmrMemberIds : regularMemberIds;

    const entering = candidates.entering.map((entry) => {
      const inVault = Boolean(
        (entry.pub_key && regularMemberIds.has(entry.pub_key.toLowerCase()))
        || regularMemberIds.has(entry.address.toLowerCase())
      );
      return {
        address: entry.address,
        short: entry.short,
        status: entry.status,
        status_since: entry.status_since,
        bond_rune: entry.bond_rune,
        in_vault: inVault
      };
    });

    const targetNodePool = [
      ...candidates.entering.map((entry) => ({
        address: entry.address,
        short: entry.short,
        status: 'Ready',
        pub_key: entry.pub_key
      })),
      ...candidates.continuingActive
    ];
    const missingNodes = pendingVaults > 0
      ? targetNodePool
        .filter((node) => {
          const pkMatch = node.pub_key && checkMemberSet.has(node.pub_key.toLowerCase());
          const addrMatch = checkMemberSet.has(node.address.toLowerCase());
          return !pkMatch && !addrMatch;
        })
        .sort((left, right) => {
          const leftSuffix = (String(left.short || '').replace(/^\./, '') || String(left.address || '').slice(-4)).toLowerCase();
          const rightSuffix = (String(right.short || '').replace(/^\./, '') || String(right.address || '').slice(-4)).toLowerCase();
          return leftSuffix.localeCompare(rightSuffix, 'en')
            || String(left.address || '').localeCompare(String(right.address || ''), 'en');
        })
      : [];

    // Filter blame failures matching this attempt height.
    const attemptFailures = recentFailures
      .filter((failure) => {
        const fh = failure.height || failure.tx_height;
        return fh === keygenHeight || (
          !hasValidReadyNodes && validInitVaults.length === 0 && checkValidity(fh, hasXmrKeygen)
        );
      })
      .map((failure) => ({
        height: failure.height || failure.tx_height,
        tx_height: failure.tx_height || failure.height,
        tx_id: failure.tx_id || '',
        round: failure.round || '',
        reason: failure.reason || '',
        is_unicast: Boolean(failure.is_unicast),
        blamed_nodes: (Array.isArray(failure.blame) ? failure.blame : []).map((addr) => {
          const node = nodesByAddress.get(addr.toLowerCase());
          return {
            address: addr,
            short: shortSuffix(addr),
            status: node?.status || 'Unknown'
          };
        })
      }));

    let substage = 'KEYGEN_SIGNING';
    if (attemptFailures.length > 0) {
      substage = 'KEYGEN_BLAMED';
    } else if (retryIntervalBlocks > 0 && elapsedBlocks >= retryIntervalBlocks && pendingVaults > 0) {
      substage = 'KEYGEN_RETRYING';
    }

    const initVaultMemberSets = attemptInitVaults.map((vault) => (
      resolveMemberSetIds(
        vault.membership.length > 0 ? vault.membership : vault.tx_members,
        nodesByPubKey,
        nodesByAddress
      )
    ));
    const voteMemberSets = attemptTssVotes.map((vote) => (
      resolveMemberSetIds(vote.pub_keys, nodesByPubKey, nodesByAddress)
    ));

    const vaultsOut = [];
    const preConsensusBlames = [];

    if (scheduledVaults.length > 0) {
      const usedInitIndices = new Set();
      const usedFailureIndices = new Set();
      const scheduledEntries = scheduledVaults.map((sched, idx) => ({
        sched,
        slotIndex: idx + 1,
        memberSet: resolveMemberSetIds(sched.members, nodesByPubKey, nodesByAddress),
        matchedInit: null,
        matchedFailure: null
      }));

      // Pass 1: Match each scheduled vault to its finalized InitVault.
      for (const entry of scheduledEntries) {
        let bestIdx = -1;
        let bestOverlap = 0;
        for (let i = 0; i < attemptInitVaults.length; i += 1) {
          if (usedInitIndices.has(i)) continue;
          if (attemptInitVaults[i].family !== entry.sched.family) continue;
          const overlap = setOverlapRatio(entry.memberSet, initVaultMemberSets[i]);
          if (overlap >= 0.5 && overlap > bestOverlap) {
            bestOverlap = overlap;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0) {
          usedInitIndices.add(bestIdx);
          entry.matchedInit = attemptInitVaults[bestIdx];
        }
      }

      // Pass 2: Match consensus tss_keygen_failure events to the exact pending vault containing blamed nodes.
      for (let fIdx = 0; fIdx < attemptFailures.length; fIdx += 1) {
        const failure = attemptFailures[fIdx];
        const blamedIds = new Set(
          (Array.isArray(failure.blamed_nodes) ? failure.blamed_nodes : [])
            .map((b) => String(b?.address || '').trim().toLowerCase())
            .filter(Boolean)
        );
        let bestEntry = null;
        let bestHits = 0;
        for (const entry of scheduledEntries) {
          if (entry.matchedInit || entry.matchedFailure) continue;
          let hits = 0;
          for (const addr of blamedIds) {
            if (entry.memberSet.has(addr)) hits += 1;
          }
          if (hits > bestHits) {
            bestHits = hits;
            bestEntry = entry;
          }
        }
        if (bestEntry) {
          bestEntry.matchedFailure = failure;
          usedFailureIndices.add(fIdx);
        }
      }
      // Fallback for any consensus failure with empty blame list.
      for (let fIdx = 0; fIdx < attemptFailures.length; fIdx += 1) {
        if (usedFailureIndices.has(fIdx)) continue;
        const fallbackEntry = scheduledEntries.find((entry) => !entry.matchedInit && !entry.matchedFailure);
        if (fallbackEntry) {
          fallbackEntry.matchedFailure = attemptFailures[fIdx];
          usedFailureIndices.add(fIdx);
        }
      }

      for (const entry of scheduledEntries) {
        const matchedVotes = [];
        for (let vIdx = 0; vIdx < attemptTssVotes.length; vIdx += 1) {
          const vote = attemptTssVotes[vIdx];
          if (vote.family !== entry.sched.family) continue;
          if (
            (entry.matchedInit && vote.pool_pub_key && vote.pool_pub_key === entry.matchedInit.pub_key)
            || setOverlapRatio(entry.memberSet, voteMemberSets[vIdx]) >= 0.5
          ) {
            matchedVotes.push(vote);
          }
        }

        const summary = buildVaultVoteAndMemberSummary({
          memberKeys: entry.sched.members,
          matchedVotes,
          matchedFailure: entry.matchedFailure,
          nodesByPubKey,
          nodesByAddress,
          majorityActiveVersion,
          currentHeight,
          hasTssVotesQueried: hasTssVotesInput
        });
        const keygenShortId = entry.sched.id ? entry.sched.id.slice(0, 6) : '';

        if (entry.matchedInit) {
          vaultsOut.push({
            pub_key: entry.matchedInit.pub_key,
            short_key: entry.matchedInit.short_key,
            family: entry.matchedInit.family,
            status: 'InitVault',
            block_height: entry.matchedInit.block_height,
            member_count: summary.member_count || entry.matchedInit.member_count,
            chains: entry.matchedInit.chains,
            median_duration_ms: entry.matchedInit.median_duration_ms ?? summary.votes?.median_time_ms ?? null,
            keygen_id: entry.sched.id,
            keygen_short_id: keygenShortId,
            slot_index: entry.slotIndex,
            ready_count: summary.ready_count,
            outdated_version_count: summary.outdated_version_count,
            jailed_count: summary.jailed_count,
            preflight_standby_count: summary.preflight_standby_count,
            votes: summary.votes,
            members: summary.members,
            failure: null
          });
        } else {
          const shortLabel = entry.sched.family === 'xmr'
            ? 'XMR PENDING'
            : `PENDING #${entry.slotIndex}`;
          if (!entry.matchedFailure && summary.votes?.leading_blame && summary.votes.leading_blame.vote_count > 0) {
            preConsensusBlames.push({
              vault_label: shortLabel,
              keygen_short_id: keygenShortId,
              ...summary.votes.leading_blame
            });
          }
          vaultsOut.push({
            pub_key: null,
            short_key: shortLabel,
            family: entry.sched.family,
            status: 'Pending',
            block_height: entry.matchedFailure
              ? (entry.matchedFailure.tx_height || entry.matchedFailure.height || null)
              : (summary.votes?.leading_blame?.last_height || null),
            member_count: summary.member_count,
            chains: entry.sched.family === 'xmr' ? ['THOR', 'XMR'] : [],
            median_duration_ms: summary.votes?.median_time_ms ?? null,
            keygen_id: entry.sched.id,
            keygen_short_id: keygenShortId,
            slot_index: entry.slotIndex,
            ready_count: summary.ready_count,
            outdated_version_count: summary.outdated_version_count,
            jailed_count: summary.jailed_count,
            preflight_standby_count: summary.preflight_standby_count,
            votes: summary.votes,
            members: summary.members,
            failure: entry.matchedFailure
          });
        }
      }

      // Defensive: include any InitVault that didn't match a KeygenBlock entry.
      for (let i = 0; i < attemptInitVaults.length; i += 1) {
        if (usedInitIndices.has(i)) continue;
        const vault = attemptInitVaults[i];
        const summary = buildVaultVoteAndMemberSummary({
          memberKeys: vault.membership.length > 0 ? vault.membership : vault.tx_members,
          matchedVotes: attemptTssVotes.filter((v) => v.pool_pub_key === vault.pub_key),
          matchedFailure: null,
          nodesByPubKey,
          nodesByAddress,
          majorityActiveVersion,
          currentHeight,
          hasTssVotesQueried: hasTssVotesInput
        });
        vaultsOut.push({
          pub_key: vault.pub_key,
          short_key: vault.short_key,
          family: vault.family,
          status: 'InitVault',
          block_height: vault.block_height,
          member_count: summary.member_count || vault.member_count,
          chains: vault.chains,
          median_duration_ms: vault.median_duration_ms ?? summary.votes?.median_time_ms ?? null,
          keygen_id: '',
          keygen_short_id: '',
          slot_index: vaultsOut.length + 1,
          ready_count: summary.ready_count,
          outdated_version_count: summary.outdated_version_count,
          jailed_count: summary.jailed_count,
          preflight_standby_count: summary.preflight_standby_count,
          votes: summary.votes,
          members: summary.members,
          failure: null
        });
      }

      // Sort: InitVaults first (by block height), then failed/voting/pending slots cleanly.
      vaultsOut.sort((left, right) => {
        const lFinal = left.status === 'InitVault' ? 0 : 1;
        const rFinal = right.status === 'InitVault' ? 0 : 1;
        if (lFinal !== rFinal) return lFinal - rFinal;
        if (lFinal === 0) {
          return (left.block_height - right.block_height) || String(left.pub_key || '').localeCompare(String(right.pub_key || ''));
        }
        const lFail = left.failure ? 0 : 1;
        const rFail = right.failure ? 0 : 1;
        if (lFail !== rFail) return lFail - rFail;
        const lVotes = Number(left.votes?.total_signers || 0);
        const rVotes = Number(right.votes?.total_signers || 0);
        if (lVotes !== rVotes) return rVotes - lVotes;
        return (left.slot_index || 0) - (right.slot_index || 0);
      });
      // Renumber pending regular slots cleanly as PENDING #1..N in display order.
      let pendingDisp = 0;
      for (const v of vaultsOut) {
        if (v.status !== 'InitVault' && v.family !== 'xmr') {
          pendingDisp += 1;
          v.short_key = `PENDING #${pendingDisp}`;
        }
      }
    } else {
      // Fallback when KeygenBlock abci_query was not available.
      const usedVoteIndices = new Set();
      attemptInitVaults.forEach((vault, idx) => {
        const matchedVotes = [];
        for (let vIdx = 0; vIdx < attemptTssVotes.length; vIdx += 1) {
          const vote = attemptTssVotes[vIdx];
          if (
            (vote.pool_pub_key && vote.pool_pub_key === vault.pub_key)
            || (vote.family === vault.family && setOverlapRatio(initVaultMemberSets[idx], voteMemberSets[vIdx]) >= 0.5)
          ) {
            matchedVotes.push(vote);
            usedVoteIndices.add(vIdx);
          }
        }
        const memberKeys = vault.membership.length > 0 ? vault.membership : vault.tx_members;
        const summary = memberKeys.length > 0 || matchedVotes.length > 0
          ? buildVaultVoteAndMemberSummary({
            memberKeys,
            matchedVotes,
            matchedFailure: null,
            nodesByPubKey,
            nodesByAddress,
            majorityActiveVersion,
            currentHeight,
            hasTssVotesQueried: hasTssVotesInput
          })
          : null;
        vaultsOut.push({
          pub_key: vault.pub_key,
          short_key: vault.short_key,
          family: vault.family,
          status: 'InitVault',
          block_height: vault.block_height,
          member_count: vault.member_count || summary?.member_count || 0,
          chains: vault.chains,
          median_duration_ms: vault.median_duration_ms ?? summary?.votes?.median_time_ms ?? null,
          keygen_id: '',
          keygen_short_id: '',
          slot_index: idx + 1,
          ready_count: summary?.ready_count || 0,
          outdated_version_count: summary?.outdated_version_count || 0,
          jailed_count: summary?.jailed_count || 0,
          preflight_standby_count: summary?.preflight_standby_count || 0,
          votes: summary?.votes || null,
          members: summary?.members || [],
          failure: null
        });
      });

      // Group any unmatched MsgTssPool votes for pending vaults by canonical pub_keys set.
      const unmatchedVoteGroups = [];
      for (let vIdx = 0; vIdx < attemptTssVotes.length; vIdx += 1) {
        if (usedVoteIndices.has(vIdx)) continue;
        const vote = attemptTssVotes[vIdx];
        const vSet = voteMemberSets[vIdx];
        let target = unmatchedVoteGroups.find((g) => g.family === vote.family && setOverlapRatio(g.memberSet, vSet) >= 0.5);
        if (!target) {
          target = { family: vote.family, memberSet: vSet, memberKeys: vote.pub_keys, votes: [] };
          unmatchedVoteGroups.push(target);
        }
        target.votes.push(vote);
      }
      const unmatchedRegularGroups = unmatchedVoteGroups.filter((g) => g.family === 'asgard');

      for (let i = 1; i <= pendingRegularVaults; i += 1) {
        const matchedFailure = attemptFailures[i - 1] || null;
        const voteGroup = unmatchedRegularGroups[i - 1] || null;
        const summary = voteGroup
          ? buildVaultVoteAndMemberSummary({
            memberKeys: voteGroup.memberKeys,
            matchedVotes: voteGroup.votes,
            matchedFailure,
            nodesByPubKey,
            nodesByAddress,
            majorityActiveVersion,
            currentHeight,
            hasTssVotesQueried: hasTssVotesInput
          })
          : null;
        if (!matchedFailure && summary?.votes?.leading_blame && summary.votes.leading_blame.vote_count > 0) {
          preConsensusBlames.push({
            vault_label: `PENDING #${i}`,
            keygen_short_id: '',
            ...summary.votes.leading_blame
          });
        }
        vaultsOut.push({
          pub_key: null,
          short_key: `PENDING #${i}`,
          family: 'asgard',
          status: 'Pending',
          block_height: matchedFailure ? (matchedFailure.tx_height || matchedFailure.height || null) : null,
          member_count: summary?.member_count || 0,
          chains: [],
          median_duration_ms: summary?.votes?.median_time_ms ?? null,
          keygen_id: '',
          keygen_short_id: '',
          slot_index: attemptInitVaults.length + i,
          ready_count: summary?.ready_count || 0,
          outdated_version_count: summary?.outdated_version_count || 0,
          jailed_count: summary?.jailed_count || 0,
          preflight_standby_count: summary?.preflight_standby_count || 0,
          votes: summary?.votes || null,
          members: summary?.members || [],
          failure: matchedFailure
        });
      }
      for (let i = 1; i <= pendingXmrVaults; i += 1) {
        vaultsOut.push({
          pub_key: null,
          short_key: 'XMR PENDING',
          family: 'xmr',
          status: 'Pending',
          block_height: null,
          member_count: 0,
          chains: ['THOR', 'XMR'],
          median_duration_ms: null,
          keygen_id: '',
          keygen_short_id: '',
          slot_index: vaultsOut.length + 1,
          ready_count: 0,
          outdated_version_count: 0,
          jailed_count: 0,
          preflight_standby_count: 0,
          votes: null,
          members: [],
          failure: null
        });
      }
    }

    if (haltChurning) {
      baseWarnings.push(
        'HALTCHURNING is active: in-flight keygen can still finalize and rotate, but no new retry tick will fire if this attempt expires.'
      );
    }
    if (chainMismatchWarning) {
      baseWarnings.push(
        'InitVault chain sets differ across vaults; rotation is blocked until late MsgTssPool reports converge.'
      );
    }
    if (isMigrating && !retiringHasSubstantialFunds) {
      baseWarnings.push(
        'A prior retiring vault still holds sub-dust gas remainders while this new churn keygen runs.'
      );
    }

    const expiryCountdown = validitySpan > 0
      ? estimateTargetHeightCountdown({
        targetHeight: expiryHeight,
        currentHeight,
        anchorTimeMs,
        secondsPerBlock
      })
      : null;

    return {
      schema_version: CHURN_TRACKER_SCHEMA_VERSION,
      active: true,
      stage: 'KEYGEN',
      substage,
      height: currentHeight,
      seconds_per_block: secondsPerBlock,
      anchor_time_ms: anchorTimeMs,
      last_churn_height: lastChurnHeight,
      attempt_height: keygenHeight,
      elapsed_blocks: elapsedBlocks,
      halt_churning: haltChurning,
      signing_halted_chains: signingHaltInfo.chains,
      steps: buildKeygenSteps({
        substage,
        completedVaults,
        expectedVaults,
        pendingVaults,
        retryRound,
        chainMismatchWarning,
        enteringCount: entering.length,
        leavingCount: candidates.leaving.length,
        configuredRounds: config.churnMigrateRounds
      }),
      validators: {
        active_count: candidates.activeCount,
        target_count: candidates.targetCount,
        entering,
        leaving: candidates.leaving
      },
      keygen: {
        keygen_height: keygenHeight,
        validity_blocks: validityBlocks,
        expiry_height: expiryHeight,
        blocks_until_expiry: blocksUntilExpiry,
        expiry_eta_ms: expiryCountdown?.etaMs || 0,
        next_churn_retry_height: nextChurnRetryHeight,
        retry_interval_blocks: retryIntervalBlocks,
        retry_round: retryRound,
        max_retry_rounds: maxRetryRounds,
        blocks_since_retry_start: blocksSinceRetryStart,
        in_ceremony_window: inCeremonyWindow,
        is_final_retry_round: isFinalRetryRound,
        final_retry_height: finalRetryHeight,
        blocks_until_final_retry: blocksUntilFinalRetry,
        final_retry_eta_ms: finalRetryEtaMs,
        next_keygen_retry_height: nextKeygenRetryHeight,
        blocks_until_keygen_retry: blocksUntilKeygenRetry,
        keygen_retry_eta_ms: keygenRetryEtaMs,
        majority_active_version: majorityActiveVersion,
        has_keygen_block: scheduledVaults.length > 0,
        has_tss_pool_votes: hasTssVotesInput || attemptTssVotes.length > 0,
        expected_vaults: expectedVaults,
        expected_regular_vaults: expectedRegularVaults,
        expected_xmr_vault: expectedXmrVault,
        completed_vaults: completedVaults,
        pending_vaults: pendingVaults,
        chain_mismatch_warning: chainMismatchWarning,
        vaults: vaultsOut,
        missing_nodes: missingNodes,
        failures: attemptFailures,
        pre_consensus_blames: preConsensusBlames
      },
      migration: null,
      origin_vaults: {},
      warnings: dedupeWarnings(baseWarnings),
      as_of: asOf
    };
  }

  // =========================================================================
  // STAGE 3: MIGRATING
  // =========================================================================
  const prevRotationHeight = Math.max(0, intValue(input.previousPayload?.migration?.rotation_height, 0));
  const rotationHeight = Math.max(
    0,
    ...retiringVaults.map((vault) => Math.max(0, intValue(vault?.status_since, 0))),
    retiringVaults.length === 0 ? prevRotationHeight : 0,
    lastChurnHeight
  );
  const elapsedBlocks = rotationHeight > 0 && currentHeight > 0
    ? Math.max(0, currentHeight - rotationHeight)
    : 0;
  const intervalBlocks = config.fundMigrationInterval;
  const configuredRounds = config.churnMigrateRounds;

  let currentRound = 0;
  let nextRoundHeight = null;
  let blocksUntilNextRound = null;
  if (intervalBlocks > 0) {
    currentRound = Math.floor(elapsedBlocks / intervalBlocks) + 1;
    blocksUntilNextRound = intervalBlocks - (elapsedBlocks % intervalBlocks);
    nextRoundHeight = rotationHeight > 0
      ? rotationHeight + (currentRound * intervalBlocks)
      : (currentHeight > 0 ? currentHeight + blocksUntilNextRound : null);
  }

  // TRAP #5: MIGRATE:<scheduledBlockHeight> items appear in /thorchain/queue/outbound.
  const outboundQueue = Array.isArray(input.outboundQueue) ? input.outboundQueue : [];
  const migrateOutbounds = outboundQueue.filter((item) => (
    String(item?.memo || '').trim().toUpperCase().startsWith('MIGRATE:')
  ));
  /** @type {Map<string, string>} */
  const activeVaultAddrToShort = new Map();
  for (const vault of activeVaults) {
    const shortKey = shortSuffix(vault?.pub_key);
    if (!shortKey) continue;
    for (const addrEntry of Array.isArray(vault?.addresses) ? vault.addresses : []) {
      const ch = String(addrEntry?.chain || '').trim().toUpperCase();
      const addr = String(addrEntry?.address || '').trim().toLowerCase();
      if (ch && addr) activeVaultAddrToShort.set(`${ch}:${addr}`, shortKey);
    }
  }

  const pendingMigratesByChain = new Map();
  const oldestMigrateHeightByChain = new Map();
  const pendingMigratesByVault = new Map();
  /** @type {Map<string, { chain: string, count: number, value_usd: number, max_age_blocks: number, overdue: boolean }>} */
  const activeMigrateChainMap = new Map();
  /** @type {Array<{ chain: string, asset: string, symbol: string, amount: number, value_usd: number, from_vault: string, to_vault: string | null, scheduled_height: number, age_blocks: number, overdue: boolean }>} */
  const activeMigratesRaw = [];

  for (const item of migrateOutbounds) {
    const rawAsset = String(item?.coin?.asset || '').trim().toUpperCase();
    const chain = String(item?.chain || assetChain(rawAsset) || '').trim().toUpperCase();
    const memoMatch = String(item?.memo || '').trim().match(/^MIGRATE:(\d+)/i);
    const scheduledHeight = Math.max(
      0,
      intValue(item?.height, 0) || (memoMatch ? intValue(memoMatch[1], 0) : 0)
    );
    const amountRaw = positiveAmount(item?.coin?.amount);
    const amount = amountRaw / E8;
    const price = pricing.byAsset.get(rawAsset) || { usdPerUnit: 0, weightPerUnit: 0 };
    const valueUsd = amount * price.usdPerUnit;
    const ageBlocks = scheduledHeight > 0 && currentHeight > 0
      ? Math.max(0, currentHeight - scheduledHeight)
      : 0;
    const overdue = scheduledHeight > 0 && ageBlocks >= config.signingTransactionPeriod;
    const vaultPubKey = String(item?.vault_pub_key || '').trim();
    const toAddr = String(item?.to_address || '').trim().toLowerCase();
    const toVault = chain && toAddr ? (activeVaultAddrToShort.get(`${chain}:${toAddr}`) || null) : null;
    const symbolPart = rawAsset.includes('.') ? rawAsset.split('.').slice(1).join('.') : rawAsset;
    const symbol = symbolPart.includes('-') ? symbolPart.split('-')[0] : symbolPart;

    if (chain) {
      pendingMigratesByChain.set(chain, (pendingMigratesByChain.get(chain) || 0) + 1);
      if (scheduledHeight > 0) {
        const prevOldest = oldestMigrateHeightByChain.get(chain) || Infinity;
        if (scheduledHeight < prevOldest) oldestMigrateHeightByChain.set(chain, scheduledHeight);
      }
      const existing = activeMigrateChainMap.get(chain) || {
        chain,
        count: 0,
        value_usd: 0,
        max_age_blocks: 0,
        overdue: false
      };
      existing.count += 1;
      existing.value_usd += valueUsd;
      existing.max_age_blocks = Math.max(existing.max_age_blocks, ageBlocks);
      if (overdue) existing.overdue = true;
      activeMigrateChainMap.set(chain, existing);
    }
    if (vaultPubKey) {
      pendingMigratesByVault.set(vaultPubKey, (pendingMigratesByVault.get(vaultPubKey) || 0) + 1);
    }
    if (chain || rawAsset) {
      activeMigratesRaw.push({
        chain,
        asset: rawAsset,
        symbol: symbol || chain,
        amount: round2(amount),
        value_usd: round2(valueUsd),
        from_vault: shortSuffix(vaultPubKey),
        to_vault: toVault,
        scheduled_height: scheduledHeight,
        age_blocks: ageBlocks,
        overdue
      });
    }
  }

  const activeMigratesOut = activeMigratesRaw
    .sort((a, b) => (b.value_usd - a.value_usd) || (b.age_blocks - a.age_blocks) || a.chain.localeCompare(b.chain))
    .slice(0, MAX_ACTIVE_MIGRATE_ITEMS);
  const activeMigrateChainsOut = [...activeMigrateChainMap.values()]
    .map((entry) => ({ ...entry, value_usd: round2(entry.value_usd) }))
    .sort((a, b) => (b.value_usd - a.value_usd) || (b.count - a.count) || a.chain.localeCompare(b.chain));

  // Group retiring vaults' pending_tx_block_heights into scheduled migrate batches.
  // When a batch ages past SigningTransactionPeriod (300 blks), it drops out of
  // /queue/outbound while ThorNode holds re-scheduling on affected chains until
  // height - txHeight > SigningTransactionPeriod * StaleMigratePendingSigningPeriodMultiplier (3,000 blks).
  const stalePruneBlocks = Math.max(
    config.signingTransactionPeriod,
    config.signingTransactionPeriod * STALE_MIGRATE_SIGNING_MULTIPLIER
  );
  /** @type {Map<number, { height: number, pendingCount: number, vaults: Set<string> }>} */
  const pendingBatchMap = new Map();
  for (const vault of retiringVaults) {
    const shortKey = shortSuffix(vault?.pub_key);
    for (const rawH of Array.isArray(vault?.pending_tx_block_heights) ? vault.pending_tx_block_heights : []) {
      const h = Math.max(0, intValue(rawH, 0));
      if (h <= 0) continue;
      const entry = pendingBatchMap.get(h) || { height: h, pendingCount: 0, vaults: new Set() };
      entry.pendingCount += 1;
      if (shortKey) entry.vaults.add(shortKey);
      pendingBatchMap.set(h, entry);
    }
  }

  const rawPendingTxOuts = input.pendingTxOuts && typeof input.pendingTxOuts === 'object'
    ? input.pendingTxOuts
    : {};
  const prevPendingBatches = Array.isArray(input.previousPayload?.migration?.pending_batches)
    ? input.previousPayload.migration.pending_batches
    : [];

  /** @type {Map<string, { count: number, pruneHeight: number, batchHeight: number, batchRound: number | null }>} */
  const heldByChain = new Map();
  const pendingBatchesOut = [...pendingBatchMap.values()]
    .sort((a, b) => a.height - b.height)
    .map((entry) => {
      const ageBlocks = currentHeight > 0 ? Math.max(0, currentHeight - entry.height) : 0;
      const pastSigningWindow = ageBlocks >= config.signingTransactionPeriod;
      const pruneHeight = entry.height + stalePruneBlocks;
      const blocksUntilPrune = currentHeight > 0 ? Math.max(0, pruneHeight - currentHeight) : stalePruneBlocks;
      const pruneCountdown = currentHeight > 0
        ? estimateTargetHeightCountdown({
          targetHeight: pruneHeight,
          currentHeight,
          anchorTimeMs,
          secondsPerBlock
        })
        : null;
      const batchRound = rotationHeight > 0 && intervalBlocks > 0 && entry.height >= rotationHeight
        ? Math.floor((entry.height - rotationHeight) / intervalBlocks) + 1
        : null;

      let decodedTxOut = decodeTxOutAbciResponse(rawPendingTxOuts[entry.height] ?? rawPendingTxOuts[String(entry.height)]);
      if (!decodedTxOut) {
        const prevMatch = prevPendingBatches.find((b) => (
          intValue(b?.height, 0) === entry.height
          && intValue(b?.pending_count, -1) === entry.pendingCount
          && b?.total_migrates != null
          && Array.isArray(b?.by_chain)
        ));
        if (prevMatch) {
          decodedTxOut = decodeTxOutAbciResponse(prevMatch);
        }
      }

      const byChain = decodedTxOut?.by_chain || [];
      if (pastSigningWindow && byChain.length > 0) {
        for (const item of byChain) {
          const prev = heldByChain.get(item.chain);
          if (!prev) {
            heldByChain.set(item.chain, {
              count: item.count,
              pruneHeight,
              batchHeight: entry.height,
              batchRound
            });
          } else {
            prev.count += item.count;
            if (pruneHeight < prev.pruneHeight) {
              prev.pruneHeight = pruneHeight;
              prev.batchHeight = entry.height;
              prev.batchRound = batchRound;
            }
          }
        }
      }

      return {
        height: entry.height,
        round: batchRound,
        pending_count: entry.pendingCount,
        vault_count: entry.vaults.size,
        vaults: [...entry.vaults].sort((a, b) => a.localeCompare(b)),
        age_blocks: ageBlocks,
        past_signing_window: pastSigningWindow,
        prune_window_blocks: stalePruneBlocks,
        prune_height: pruneHeight,
        blocks_until_prune: blocksUntilPrune,
        prune_eta_ms: pruneCountdown?.etaMs || 0,
        total_migrates: decodedTxOut ? decodedTxOut.total_migrates : null,
        observed_migrates: decodedTxOut ? decodedTxOut.observed_migrates : null,
        unobserved_migrates: decodedTxOut ? decodedTxOut.unobserved_migrates : null,
        by_chain: byChain
      };
    });

  const stalePendingCount = pendingBatchesOut
    .filter((batch) => batch.past_signing_window)
    .reduce((sum, batch) => sum + batch.pending_count, 0);

  const originMap = normalizeOriginVaultMap(input.originVaults, input.previousPayload);
  /** @type {Record<string, { pub_key: string, status_since: number, coins: Array<{ asset: string, amount: string }> }>} */
  const retainedOriginVaults = {};
  let matchedOriginCount = 0;

  if (retiringVaults.length > 0) {
    for (const vault of retiringVaults) {
      const pubKey = String(vault?.pub_key || '').trim();
      const statusSince = Math.max(0, intValue(vault?.status_since, 0));
      if (!pubKey) continue;
      const cacheKey = statusSince > 0 ? `${pubKey}:${statusSince}` : pubKey;
      const found = (statusSince > 0 && originMap.get(cacheKey)) || originMap.get(pubKey);
      if (found && Array.isArray(found.coins) && found.coins.length > 0) {
        retainedOriginVaults[cacheKey] = {
          pub_key: pubKey,
          status_since: statusSince || found.status_since,
          coins: found.coins
        };
        matchedOriginCount += 1;
      }
    }
  } else if (hasUncreditedMigratesInput) {
    // Preserve origin snapshot across the post-drain confirmation tail (when all
    // retiring vaults have already dropped to InactiveVault while L1 migrates
    // still sit in the mempool awaiting ActiveVault credit).
    for (const [key, found] of originMap.entries()) {
      if (!key.includes(':')) continue;
      if (rotationHeight > 0 && found.status_since > 0 && found.status_since !== rotationHeight) continue;
      if (Array.isArray(found.coins) && found.coins.length > 0) {
        retainedOriginVaults[key] = {
          pub_key: found.pub_key,
          status_since: found.status_since,
          coins: found.coins
        };
        matchedOriginCount += 1;
      }
    }
  }

  const useOriginBasis = retiringVaults.length > 0
    ? matchedOriginCount === retiringVaults.length
    : matchedOriginCount > 0;

  // Normalize confirmed-uncredited broadcast MIGRATE transactions (debited from
  // RetiringVault via ObservedTxOut, awaiting L1 confirmation & ActiveVault credit
  // via ObservedTxInVoter.updated_vault === true).
  /** @type {Set<string>} */
  const seenUncreditedHashes = new Set();
  /** @type {Map<string, { count: number, value_usd: number, weight: number, oldest_round_height: number }>} */
  const uncreditedByChain = new Map();
  /** @type {Map<string, { count: number, value_usd: number, weight: number }>} */
  const uncreditedByVault = new Map();
  /** @type {Array<{ out_hash: string, chain: string, asset: string, symbol: string, amount_e8: string, amount: number, value_usd: number, from_vault: string, vault_pub_key: string, to_address: string, to_vault: string | null, round_height: number, age_blocks: number }>} */
  const uncreditedMigratesRaw = [];
  let totalUncreditedUsd = 0;
  let totalUncreditedWeight = 0;

  for (const item of rawUncreditedInput) {
    const outHash = String(item?.out_hash || '').trim().toUpperCase();
    if (!outHash || /^0+$/.test(outHash) || seenUncreditedHashes.has(outHash)) continue;
    const rawAsset = String(item?.asset || '').trim().toUpperCase();
    const chain = String(item?.chain || assetChain(rawAsset) || '').trim().toUpperCase();
    const amountRaw = positiveAmount(item?.amount_e8 ?? item?.amount);
    if (!chain || chain === 'THOR' || !rawAsset || amountRaw <= 0) continue;
    seenUncreditedHashes.add(outHash);

    const amount = amountRaw / E8;
    const price = pricing.byAsset.get(rawAsset) || { usdPerUnit: 0, weightPerUnit: 0 };
    const valueUsd = amount * price.usdPerUnit;
    const weight = amount * price.weightPerUnit;
    const vaultPubKey = String(item?.vault_pub_key || '').trim();
    const fromVault = String(item?.from_vault || shortSuffix(vaultPubKey) || '').trim();
    const toAddr = String(item?.to_address || '').trim().toLowerCase();
    const toVault = String(item?.to_vault || (toAddr ? (activeVaultAddrToShort.get(`${chain}:${toAddr}`) || '') : '')).trim() || null;
    const roundHeight = Math.max(0, intValue(item?.round_height, 0));
    const ageBlocks = roundHeight > 0 && currentHeight > 0
      ? Math.max(0, currentHeight - roundHeight)
      : Math.max(0, intValue(item?.age_blocks, 0));
    const symbolPart = rawAsset.includes('.') ? rawAsset.split('.').slice(1).join('.') : rawAsset;
    const symbol = symbolPart.includes('-') ? symbolPart.split('-')[0] : symbolPart;

    totalUncreditedUsd += valueUsd;
    totalUncreditedWeight += weight;

    const chainEntry = uncreditedByChain.get(chain) || {
      count: 0,
      value_usd: 0,
      weight: 0,
      oldest_round_height: Infinity
    };
    chainEntry.count += 1;
    chainEntry.value_usd += valueUsd;
    chainEntry.weight += weight;
    if (roundHeight > 0 && roundHeight < chainEntry.oldest_round_height) {
      chainEntry.oldest_round_height = roundHeight;
    }
    uncreditedByChain.set(chain, chainEntry);

    if (vaultPubKey) {
      const vaultEntry = uncreditedByVault.get(vaultPubKey) || { count: 0, value_usd: 0, weight: 0 };
      vaultEntry.count += 1;
      vaultEntry.value_usd += valueUsd;
      vaultEntry.weight += weight;
      uncreditedByVault.set(vaultPubKey, vaultEntry);
    }

    uncreditedMigratesRaw.push({
      out_hash: outHash,
      chain,
      asset: rawAsset,
      symbol: symbol || chain,
      amount_e8: String(Math.round(amountRaw)),
      amount: round2(amount),
      value_usd: round2(valueUsd),
      from_vault: fromVault,
      vault_pub_key: vaultPubKey,
      to_address: item?.to_address ? String(item.to_address).trim() : '',
      to_vault: toVault,
      round_height: roundHeight,
      age_blocks: ageBlocks
    });
  }

  const uncreditedMigratesAll = uncreditedMigratesRaw
    .sort((a, b) => (b.value_usd - a.value_usd) || (b.age_blocks - a.age_blocks) || a.chain.localeCompare(b.chain));
  const uncreditedMigratesOut = uncreditedMigratesAll.slice(0, MAX_ACTIVE_MIGRATE_ITEMS);
  const uncreditedMigrateChainsOut = [...uncreditedByChain.entries()]
    .map(([chain, stats]) => ({
      chain,
      count: stats.count,
      value_usd: round2(stats.value_usd),
      oldest_round_height: stats.oldest_round_height < Infinity ? stats.oldest_round_height : null
    }))
    .sort((a, b) => (b.value_usd - a.value_usd) || (b.count - a.count) || a.chain.localeCompare(b.chain));

  /** @type {Map<string, any>} */
  const chainStats = new Map();
  const ensureChain = (chain) => {
    const key = String(chain || '').trim().toUpperCase();
    if (!key || key === 'THOR') return null;
    if (!chainStats.has(key)) {
      chainStats.set(key, {
        chain: key,
        activeUsd: 0,
        activeWeight: 0,
        retiringUsd: 0,
        retiringWeight: 0,
        originUsd: 0,
        originWeight: 0,
        uncreditedMigrates: 0,
        uncreditedUsd: 0,
        uncreditedWeight: 0,
        oldestUncreditedRoundHeight: Infinity,
        remainingAssets: 0,
        allRemainingSubDust: true,
        gasHold: false,
        oldestPendingVaultHeight: Infinity
      });
    }
    return chainStats.get(key);
  };
  for (const [chain, stats] of uncreditedByChain.entries()) {
    const entry = ensureChain(chain);
    if (entry) {
      entry.uncreditedMigrates = stats.count;
      entry.uncreditedUsd = stats.value_usd;
      entry.uncreditedWeight = stats.weight;
      entry.oldestUncreditedRoundHeight = stats.oldest_round_height;
    }
  }

  let totalActiveUsd = 0;
  let totalActiveWeight = 0;
  for (const vault of activeVaults) {
    for (const coin of Array.isArray(vault?.coins) ? vault.coins : []) {
      const amount = positiveAmount(coin?.amount);
      if (amount <= 0) continue;
      const asset = String(coin.asset || '').trim().toUpperCase();
      const chain = assetChain(asset);
      const price = pricing.byAsset.get(asset) || { usdPerUnit: 0, weightPerUnit: 0 };
      const usd = (amount / E8) * price.usdPerUnit;
      const weight = (amount / E8) * price.weightPerUnit;
      totalActiveUsd += usd;
      totalActiveWeight += weight;
      const entry = ensureChain(chain);
      if (entry) {
        entry.activeUsd += usd;
        entry.activeWeight += weight;
      }
    }
  }

  let totalOriginWeight = 0;
  /** @type {Map<string, { originUsd: number, originWeight: number, originCoins: number }>} */
  const originStatsByPubKey = new Map();
  for (const origin of Object.values(retainedOriginVaults)) {
    let vOriginUsd = 0;
    let vOriginWeight = 0;
    let vOriginCoins = 0;
    for (const coin of origin.coins) {
      const amount = positiveAmount(coin?.amount);
      if (amount <= 0) continue;
      const asset = String(coin.asset || '').trim().toUpperCase();
      const chain = assetChain(asset);
      const price = pricing.byAsset.get(asset) || { usdPerUnit: 0, weightPerUnit: 0 };
      const usd = (amount / E8) * price.usdPerUnit;
      const weight = (amount / E8) * price.weightPerUnit;
      vOriginUsd += usd;
      vOriginWeight += weight;
      vOriginCoins += 1;
      if (useOriginBasis) {
        totalOriginWeight += weight;
        const entry = ensureChain(chain);
        if (entry) {
          entry.originUsd += usd;
          entry.originWeight += weight;
        }
      }
    }
    originStatsByPubKey.set(origin.pub_key, {
      originUsd: vOriginUsd,
      originWeight: vOriginWeight,
      originCoins: vOriginCoins
    });
  }

  let totalRetiringUsd = 0;
  let totalRetiringWeight = 0;
  let totalRemainingCoins = 0;

  const retiringVaultsOut = retiringVaults
    .map((vault) => {
      const pubKey = String(vault?.pub_key || '').trim();
      const statusSince = Math.max(0, intValue(vault?.status_since, 0));
      const nonZeroCoins = (Array.isArray(vault?.coins) ? vault.coins : [])
        .filter((coin) => positiveAmount(coin?.amount) > 0);
      const coinsByChainCount = new Map();
      let vaultRemainingUsd = 0;
      let vaultRemainingWeight = 0;
      let allCoinsSubDust = nonZeroCoins.length > 0;

      const vaultPendingHeights = (Array.isArray(vault?.pending_tx_block_heights)
        ? vault.pending_tx_block_heights
        : [])
        .map((h) => Math.max(0, intValue(h, 0)))
        .filter((h) => h > 0);
      const oldestVaultPendingHeight = vaultPendingHeights.length > 0
        ? Math.min(...vaultPendingHeights)
        : Infinity;

      for (const coin of nonZeroCoins) {
        const amount = positiveAmount(coin.amount);
        const asset = String(coin.asset || '').trim().toUpperCase();
        const chain = assetChain(asset);
        const price = pricing.byAsset.get(asset) || { usdPerUnit: 0, weightPerUnit: 0 };
        const usd = (amount / E8) * price.usdPerUnit;
        const weight = (amount / E8) * price.weightPerUnit;
        vaultRemainingUsd += usd;
        vaultRemainingWeight += weight;
        totalRetiringUsd += usd;
        totalRetiringWeight += weight;
        totalRemainingCoins += 1;

        const coinSubDust = isCoinSubDust(coin, pricing);
        if (!coinSubDust) allCoinsSubDust = false;

        if (chain && chain !== 'THOR') {
          coinsByChainCount.set(chain, (coinsByChainCount.get(chain) || 0) + 1);
          const chainEntry = ensureChain(chain);
          if (chainEntry) {
            chainEntry.retiringUsd += usd;
            chainEntry.retiringWeight += weight;
            chainEntry.remainingAssets += 1;
            if (!coinSubDust) chainEntry.allRemainingSubDust = false;
            if (oldestVaultPendingHeight < chainEntry.oldestPendingVaultHeight) {
              chainEntry.oldestPendingVaultHeight = oldestVaultPendingHeight;
            }
          }
        }
      }

      // Per ThorNode manager_network_current.go: gas hold defers the gas asset
      // on the final non-gas round whenever vault.CoinLengthByChain(chain) > 1.
      const gasHoldChains = [];
      for (const [chain, count] of coinsByChainCount.entries()) {
        if (count > 1 && intervalBlocks > 0 && currentRound === configuredRounds) {
          gasHoldChains.push(chain);
          const chainEntry = ensureChain(chain);
          if (chainEntry) chainEntry.gasHold = true;
        }
      }
      gasHoldChains.sort((left, right) => left.localeCompare(right));

      const pendingTxCount = Math.max(
        vaultPendingHeights.length,
        pendingMigratesByVault.get(pubKey) || 0
      );
      const hasDeficit = Array.isArray(vault?.deficit)
        ? vault.deficit.length > 0
        : intValue(vault?.deficit_count, 0) > 0;

      const vaultOrigin = originStatsByPubKey.get(pubKey) || null;
      const vaultUncredited = uncreditedByVault.get(pubKey) || { count: 0, value_usd: 0, weight: 0 };
      const vaultUnmigratedWeight = vaultRemainingWeight + vaultUncredited.weight;
      const vaultIsComplete = nonZeroCoins.length === 0 && vaultUncredited.count === 0;
      let vaultProgressPct = null;
      if (vaultIsComplete) {
        vaultProgressPct = 100;
      } else if (vaultOrigin && vaultOrigin.originWeight > 0) {
        const denom = Math.max(vaultOrigin.originWeight, vaultUnmigratedWeight);
        const rawPct = ((denom - vaultUnmigratedWeight) / denom) * 100;
        vaultProgressPct = Math.min(99.9, Math.max(0, round1(rawPct)));
      }

      return {
        pub_key: pubKey,
        short_key: shortSuffix(pubKey),
        family: isXmrMonovault(vault) ? 'xmr' : 'asgard',
        status_since: statusSince,
        remaining_coins_count: nonZeroCoins.length,
        remaining_value_usd: round2(vaultRemainingUsd),
        uncredited_migrates: vaultUncredited.count,
        uncredited_value_usd: round2(vaultUncredited.value_usd),
        origin_value_usd: vaultOrigin ? round2(vaultOrigin.originUsd) : null,
        origin_coins_count: vaultOrigin ? vaultOrigin.originCoins : null,
        progress_pct: vaultProgressPct,
        pending_tx_count: pendingTxCount,
        has_deficit: hasDeficit,
        gas_hold_chains: gasHoldChains,
        sub_dust_only: Boolean(allCoinsSubDust && nonZeroCoins.length > 0 && vaultUncredited.count === 0)
      };
    })
    .sort((left, right) => (
      ((right.remaining_value_usd + right.uncredited_value_usd) - (left.remaining_value_usd + left.uncredited_value_usd))
      || ((right.remaining_coins_count + right.uncredited_migrates) - (left.remaining_coins_count + left.uncredited_migrates))
      || left.pub_key.localeCompare(right.pub_key)
    ));

  // Ensure any chain appearing in retiringVaults.chains or migrateOutbounds is represented.
  for (const vault of retiringVaults) {
    for (const chain of Array.isArray(vault?.chains) ? vault.chains : []) {
      ensureChain(chain);
    }
  }
  for (const chain of pendingMigratesByChain.keys()) {
    ensureChain(chain);
  }

  const haltedSet = new Set(signingHaltInfo.chains);
  const retiringSigningHaltedChains = [];
  const chainsOut = [...chainStats.values()]
    .map((entry) => {
      const signingHalted = signingHaltInfo.globalHalted || haltedSet.has(entry.chain);
      if (signingHalted && entry.remainingAssets > 0) {
        retiringSigningHaltedChains.push(entry.chain);
      }
      const pendingMigrates = pendingMigratesByChain.get(entry.chain) || 0;
      const uncreditedMigratesCount = entry.uncreditedMigrates || 0;
      const unmigratedWeight = entry.retiringWeight + (entry.uncreditedWeight || 0);
      const isChainCredited = entry.remainingAssets === 0
        && pendingMigrates === 0
        && uncreditedMigratesCount === 0;
      let rawPct;
      if (isChainCredited) {
        rawPct = 100;
      } else if (useOriginBasis && entry.originWeight > 0) {
        const denom = Math.max(entry.originWeight, unmigratedWeight);
        rawPct = ((denom - unmigratedWeight) / denom) * 100;
      } else if (entry.activeWeight + unmigratedWeight > 0) {
        rawPct = (entry.activeWeight / (entry.activeWeight + unmigratedWeight)) * 100;
      } else {
        rawPct = 0;
      }
      const progressPct = isChainCredited
        ? 100
        : Math.min(99.9, Math.max(0, round1(rawPct)));

      const oldestMigrate = oldestMigrateHeightByChain.get(entry.chain) || Infinity;
      const oldestMigrateHeight = oldestMigrate < Infinity ? oldestMigrate : null;
      const oldestMigrateAgeBlocks = oldestMigrateHeight != null && currentHeight > 0
        ? Math.max(0, currentHeight - oldestMigrateHeight)
        : null;
      const migrateOverdue = oldestMigrateAgeBlocks != null
        && oldestMigrateAgeBlocks >= config.signingTransactionPeriod;
      const heldInfo = heldByChain.get(entry.chain) || null;
      const pastGasSweepWithFunds = intervalBlocks > 0
        && currentRound > configuredRounds + 1
        && entry.remainingAssets > 0
        && !entry.allRemainingSubDust;
      // Note: Do NOT derive per-chain stalls from vault.pending_tx_block_heights,
      // because that array is vault-wide and a signing halt on one chain (e.g. ETH)
      // would falsely mark unrelated chains in the same retiring vault as stalled.
      const stalled = entry.remainingAssets > 0 && Boolean(
        signingHalted
        || intervalBlocks <= 0
        || migrateOverdue
        || heldInfo
        || pastGasSweepWithFunds
      );
      let stallReason = '';
      if (stalled) {
        if (signingHalted) {
          stallReason = `Outbound signing is halted on ${entry.chain}`;
        } else if (intervalBlocks <= 0) {
          stallReason = 'FUNDMIGRATIONINTERVAL=0 (migration rounds paused)';
        } else if (migrateOverdue) {
          stallReason = `${pendingMigrates} MIGRATE outbound${pendingMigrates === 1 ? '' : 's'} queued ${oldestMigrateAgeBlocks} blks since #${oldestMigrateHeight} (>${config.signingTransactionPeriod} blk signing window)`;
        } else if (heldInfo) {
          const rdTag = heldInfo.batchRound ? `R${heldInfo.batchRound} ` : '';
          stallReason = `${heldInfo.count} unobserved ${rdTag}migrate${heldInfo.count === 1 ? '' : 's'} (#${heldInfo.batchHeight}) holding re-schedule until ${stalePruneBlocks.toLocaleString('en-US')}-blk auto-prune at #${heldInfo.pruneHeight}`;
        } else if (pastGasSweepWithFunds) {
          stallReason = `Non-dust funds still remain in Round ${currentRound} (past Round ${configuredRounds + 1} gas sweep)`;
        }
      }

      return {
        chain: entry.chain,
        progress_pct: progressPct,
        remaining_value_usd: round2(entry.retiringUsd),
        active_value_usd: round2(entry.activeUsd),
        uncredited_migrates: uncreditedMigratesCount,
        uncredited_value_usd: round2(entry.uncreditedUsd || 0),
        oldest_uncredited_round_height: entry.oldestUncreditedRoundHeight < Infinity
          ? entry.oldestUncreditedRoundHeight
          : null,
        remaining_assets: entry.remainingAssets,
        pending_migrates: pendingMigrates,
        oldest_migrate_height: oldestMigrateHeight,
        oldest_migrate_age_blocks: oldestMigrateAgeBlocks,
        held_migrate_count: heldInfo ? heldInfo.count : 0,
        held_prune_height: heldInfo ? heldInfo.pruneHeight : null,
        all_remaining_sub_dust: Boolean(entry.remainingAssets > 0 && entry.allRemainingSubDust && uncreditedMigratesCount === 0),
        signing_halted: signingHalted,
        gas_hold: entry.gasHold,
        stalled,
        stall_reason: stallReason
      };
    })
    .filter((row) => (
      row.remaining_assets > 0
      || row.pending_migrates > 0
      || row.uncredited_migrates > 0
      || row.active_value_usd > 0
    ))
    .sort((left, right) => (
      ((right.remaining_value_usd + right.uncredited_value_usd) - (left.remaining_value_usd + left.uncredited_value_usd))
      || ((right.remaining_assets + right.uncredited_migrates) - (left.remaining_assets + left.uncredited_migrates))
      || left.chain.localeCompare(right.chain)
    ));

  const effectiveBasis = useOriginBasis && totalOriginWeight > 0 ? 'origin_vaults' : 'active_share';
  const totalUnmigratedWeight = totalRetiringWeight + totalUncreditedWeight;
  const allFundsCredited = totalRemainingCoins === 0
    && migrateOutbounds.length === 0
    && uncreditedMigratesAll.length === 0;
  let overallRawPct;
  if (allFundsCredited) {
    overallRawPct = 100;
  } else if (effectiveBasis === 'origin_vaults') {
    const denom = Math.max(totalOriginWeight, totalUnmigratedWeight);
    overallRawPct = denom > 0 ? ((denom - totalUnmigratedWeight) / denom) * 100 : 0;
  } else if (totalActiveWeight + totalUnmigratedWeight > 0) {
    overallRawPct = (totalActiveWeight / (totalActiveWeight + totalUnmigratedWeight)) * 100;
  } else {
    overallRawPct = 0;
  }
  const progressPct = allFundsCredited
    ? 100
    : Math.min(99.9, Math.max(0, round1(overallRawPct)));

  const allSubDust = retiringVaultsOut.length > 0
    && retiringVaultsOut.every((vault) => vault.sub_dust_only)
    && uncreditedMigratesAll.length === 0;
  const hasGasHold = chainsOut.some((chain) => chain.gas_hold);
  const hasStalledChain = chainsOut.some((chain) => chain.stalled);
  const confirmingOnly = retiringVaults.length === 0 && uncreditedMigratesAll.length > 0;
  const substage = computeMigrationSubstage({
    intervalBlocks,
    currentRound,
    configuredRounds,
    allSubDust,
    hasGasHold,
    confirmingOnly
  });

  // Derive validator rotation IN/OUT delta at rotationHeight from /thorchain/nodes.
  const rotatedIn = rotationHeight > 0
    ? activeNodes
      .filter((node) => {
        const activeBlock = Math.max(0, intValue(node?.active_block_height, 0));
        const statusSince = Math.max(0, intValue(node?.status_since, 0));
        return activeBlock === rotationHeight || statusSince === rotationHeight;
      })
      .map((node) => {
        const address = String(node?.node_address || '').trim();
        return {
          address,
          short: shortSuffix(address),
          status: 'Active',
          status_since: Math.max(0, intValue(node?.status_since, 0)),
          bond_rune: round2(numberValue(node?.total_bond ?? node?.bond, 0) / E8),
          in_vault: true
        };
      })
      .filter((entry) => entry.address)
      .sort((left, right) => right.bond_rune - left.bond_rune || left.address.localeCompare(right.address))
    : [];

  const rotatedOut = rotationHeight > 0
    ? nodes
      .filter((node) => (
        (node?.status === 'Standby' || node?.status === 'Disabled')
        && Math.max(0, intValue(node?.status_since, 0)) === rotationHeight
      ))
      .map((node) => {
        const address = String(node?.node_address || '').trim();
        const forced = node?.forced_to_leave === true || node?.status === 'Disabled';
        const requested = node?.requested_to_leave === true;
        return {
          address,
          short: shortSuffix(address),
          reason: forced ? 'forced' : (requested ? 'requested' : 'score'),
          leave_score: Math.max(0, intValue(node?.leave_height, 0)),
          bond_rune: round2(numberValue(node?.total_bond ?? node?.bond, 0) / E8)
        };
      })
      .filter((entry) => entry.address)
      .sort((left, right) => left.address.localeCompare(right.address))
    : [];

  if (substage === 'MIGRATING_PAUSED') {
    baseWarnings.push('FUNDMIGRATIONINTERVAL is 0: scheduled fund migration rounds are paused.');
  }
  if (retiringSigningHaltedChains.length > 0) {
    const chainWord = pluralize(retiringSigningHaltedChains.length, 'chain');
    baseWarnings.push(
      `Outbound signing halted on retiring ${chainWord}: ${retiringSigningHaltedChains.join(', ')} — MIGRATE outbounds cannot sign until signing resumes.`
    );
  }
  if (haltChurning) {
    baseWarnings.push('HALTCHURNING is active; ongoing fund migration continues unaffected.');
  }

  const nextRoundCountdown = nextRoundHeight != null && intervalBlocks > 0
    ? estimateTargetHeightCountdown({
      targetHeight: nextRoundHeight,
      currentHeight,
      anchorTimeMs,
      secondsPerBlock
    })
    : null;

  return {
    schema_version: CHURN_TRACKER_SCHEMA_VERSION,
    active: true,
    stage: 'MIGRATING',
    substage,
    height: currentHeight,
    seconds_per_block: secondsPerBlock,
    anchor_time_ms: anchorTimeMs,
    last_churn_height: lastChurnHeight,
    attempt_height: rotationHeight,
    elapsed_blocks: elapsedBlocks,
    halt_churning: haltChurning,
    signing_halted_chains: signingHaltInfo.chains,
    steps: buildMigrationSteps({
      substage,
      activeVaultCount: activeVaults.length,
      rotationHeight,
      enteringCount: rotatedIn.length,
      leavingCount: rotatedOut.length,
      currentRound,
      progressPct,
      hasSigningHaltOnRetiring: retiringSigningHaltedChains.length > 0,
      hasStalledChain
    }),
    validators: {
      active_count: activeNodes.length,
      target_count: activeNodes.length,
      entering: rotatedIn,
      leaving: rotatedOut
    },
    keygen: null,
    migration: {
      rotation_height: rotationHeight,
      current_round: currentRound,
      configured_rounds: configuredRounds,
      interval_blocks: intervalBlocks,
      signing_period_blocks: config.signingTransactionPeriod,
      stale_prune_blocks: stalePruneBlocks,
      next_round_height: nextRoundHeight,
      blocks_until_next_round: blocksUntilNextRound,
      next_round_eta_ms: nextRoundCountdown?.etaMs || 0,
      progress_pct: progressPct,
      progress_basis: effectiveBasis,
      active_value_usd: round2(totalActiveUsd),
      retiring_value_usd: round2(totalRetiringUsd),
      uncredited_migrate_count: uncreditedMigratesAll.length,
      uncredited_value_usd: round2(totalUncreditedUsd),
      uncredited_migrates: uncreditedMigratesOut,
      uncredited_migrate_chains: uncreditedMigrateChainsOut,
      pending_migrate_count: migrateOutbounds.length,
      stale_pending_count: stalePendingCount,
      active_migrates: activeMigratesOut,
      active_migrate_chains: activeMigrateChainsOut,
      pending_batches: pendingBatchesOut,
      retiring_vaults: retiringVaultsOut,
      chains: chainsOut
    },
    origin_vaults: retainedOriginVaults,
    warnings: dedupeWarnings(baseWarnings),
    as_of: asOf
  };
}

function resolveHeadAnchorMs(head, nowMs, fallbackMs) {
  const rawTimeMs = numberValue(head?.time_ms, 0);
  if (rawTimeMs > 0) return rawTimeMs;
  const parsedTime = Date.parse(String(head?.time ?? head?.blockTime ?? ''));
  if (Number.isFinite(parsedTime) && parsedTime > 0) return parsedTime;
  const explicitNow = numberValue(nowMs, 0);
  if (explicitNow > 0) return explicitNow;
  return numberValue(fallbackMs, Date.now());
}

/**
 * Pure per-block SSE `head` overlay that advances block heights, elapsed
 * counters, Bifrost retry ticks, expiry countdowns, and migration round ticks
 * smoothly between full snapshots without issuing upstream calls.
 */
export function applyChurnTrackerHeadOverlay(model, head, nowMs = Date.now()) {
  if (!model || typeof model !== 'object' || !head || typeof head !== 'object') {
    return model;
  }
  const headHeight = Math.max(0, intValue(head.height, 0));
  const currentHeight = Math.max(0, intValue(model.height, 0));
  if (headHeight <= 0 || headHeight <= currentHeight) {
    return model;
  }

  if (!model.active) {
    return {
      ...model,
      height: headHeight
    };
  }

  const secondsPerBlock = clampSecondsPerBlock(model.seconds_per_block);
  const anchorTimeMs = resolveHeadAnchorMs(head, nowMs, model.anchor_time_ms);

  if (model.stage === 'KEYGEN' && model.keygen) {
    const kg = model.keygen;
    const keygenHeight = Math.max(0, intValue(kg.keygen_height, 0));
    const elapsedBlocks = keygenHeight > 0 ? Math.max(0, headHeight - keygenHeight) : model.elapsed_blocks;
    const expiryHeight = Math.max(0, intValue(kg.expiry_height, 0));
    const validityBlocks = Math.max(
      0,
      intValue(kg.validity_blocks, expiryHeight > keygenHeight ? expiryHeight - keygenHeight : 0)
    );
    const blocksUntilExpiry = expiryHeight > 0 ? Math.max(0, expiryHeight - headHeight) : 0;
    const retryIntervalBlocks = Math.max(0, intValue(kg.retry_interval_blocks, 0));

    const retrySchedule = computeBifrostRetrySchedule({
      keygenHeight,
      currentHeight: headHeight,
      validityBlocks,
      retryIntervalBlocks,
      anchorTimeMs,
      secondsPerBlock
    });
    const {
      retryRound,
      maxRetryRounds,
      nextKeygenRetryHeight,
      blocksUntilKeygenRetry,
      keygenRetryEtaMs,
      blocksSinceRetryStart,
      inCeremonyWindow,
      finalRetryHeight,
      blocksUntilFinalRetry,
      finalRetryEtaMs,
      isFinalRetryRound
    } = retrySchedule;

    let substage = model.substage;
    if (
      substage !== 'KEYGEN_BLAMED'
      && (!Array.isArray(kg.failures) || kg.failures.length === 0)
      && retryIntervalBlocks > 0
      && elapsedBlocks >= retryIntervalBlocks
      && intValue(kg.pending_vaults, 0) > 0
    ) {
      substage = 'KEYGEN_RETRYING';
    }

    const expiryCountdown = expiryHeight > 0
      ? estimateTargetHeightCountdown({
        targetHeight: expiryHeight,
        currentHeight: headHeight,
        anchorTimeMs,
        secondsPerBlock
      })
      : null;

    const configuredRounds = model.steps?.find((s) => s.id === 'migration')?.summary?.match(/\d+/)?.[0]
      ? intValue(model.steps.find((s) => s.id === 'migration').summary.match(/\d+/)[0], 2)
      : 2;

    return {
      ...model,
      height: headHeight,
      anchor_time_ms: anchorTimeMs,
      elapsed_blocks: elapsedBlocks,
      substage,
      steps: buildKeygenSteps({
        substage,
        completedVaults: intValue(kg.completed_vaults, 0),
        expectedVaults: intValue(kg.expected_vaults, 0),
        pendingVaults: intValue(kg.pending_vaults, 0),
        retryRound,
        chainMismatchWarning: Boolean(kg.chain_mismatch_warning),
        enteringCount: Array.isArray(model.validators?.entering) ? model.validators.entering.length : 0,
        leavingCount: Array.isArray(model.validators?.leaving) ? model.validators.leaving.length : 0,
        configuredRounds
      }),
      keygen: {
        ...kg,
        blocks_until_expiry: blocksUntilExpiry,
        expiry_eta_ms: expiryCountdown?.etaMs || 0,
        retry_round: retryRound,
        max_retry_rounds: maxRetryRounds,
        blocks_since_retry_start: blocksSinceRetryStart,
        in_ceremony_window: inCeremonyWindow,
        is_final_retry_round: isFinalRetryRound,
        final_retry_height: finalRetryHeight,
        blocks_until_final_retry: blocksUntilFinalRetry,
        final_retry_eta_ms: finalRetryEtaMs,
        next_keygen_retry_height: nextKeygenRetryHeight,
        blocks_until_keygen_retry: blocksUntilKeygenRetry,
        keygen_retry_eta_ms: keygenRetryEtaMs
      }
    };
  }

  if (model.stage === 'MIGRATING' && model.migration) {
    const mig = model.migration;
    const rotationHeight = Math.max(0, intValue(mig.rotation_height, 0));
    const intervalBlocks = Math.max(0, intValue(mig.interval_blocks, 0));
    const configuredRounds = Math.max(2, intValue(mig.configured_rounds, 2));
    const elapsedBlocks = rotationHeight > 0 ? Math.max(0, headHeight - rotationHeight) : model.elapsed_blocks;

    let currentRound = intValue(mig.current_round, 0);
    let nextRoundHeight = mig.next_round_height ?? null;
    let blocksUntilNextRound = mig.blocks_until_next_round ?? null;
    if (intervalBlocks > 0 && rotationHeight > 0) {
      currentRound = Math.floor(elapsedBlocks / intervalBlocks) + 1;
      blocksUntilNextRound = intervalBlocks - (elapsedBlocks % intervalBlocks);
      nextRoundHeight = rotationHeight + (currentRound * intervalBlocks);
    }

    const retiringVaults = Array.isArray(mig.retiring_vaults) ? mig.retiring_vaults : [];
    const chains = Array.isArray(mig.chains) ? mig.chains : [];
    const uncreditedCount = Math.max(0, intValue(mig.uncredited_migrate_count, 0));
    const allSubDust = retiringVaults.length > 0
      && retiringVaults.every((v) => v?.sub_dust_only === true)
      && uncreditedCount === 0;
    const hasGasHold = chains.some((c) => c?.gas_hold === true);
    const hasStalledChain = chains.some((c) => c?.stalled === true);
    const hasSigningHaltOnRetiring = chains.some((c) => c?.signing_halted === true && intValue(c?.remaining_assets, 0) > 0);
    const confirmingOnly = retiringVaults.length === 0 && uncreditedCount > 0;
    const substage = computeMigrationSubstage({
      intervalBlocks,
      currentRound,
      configuredRounds,
      allSubDust,
      hasGasHold,
      confirmingOnly
    });
    const nextRoundCountdown = nextRoundHeight != null && intervalBlocks > 0
      ? estimateTargetHeightCountdown({
        targetHeight: nextRoundHeight,
        currentHeight: headHeight,
        anchorTimeMs,
        secondsPerBlock
      })
      : null;
    const activeVaultCount = model.steps?.find((s) => s.id === 'keygen')?.summary?.match(/\d+/)?.[0]
      ? intValue(model.steps.find((s) => s.id === 'keygen').summary.match(/\d+/)[0], 0)
      : 0;
    const signingPeriodBlocks = Math.max(1, intValue(mig.signing_period_blocks, DEFAULT_CHURN_CONFIG.signingTransactionPeriod));
    const stalePruneBlocks = Math.max(
      signingPeriodBlocks,
      intValue(mig.stale_prune_blocks, signingPeriodBlocks * STALE_MIGRATE_SIGNING_MULTIPLIER)
    );
    const overlaidActiveMigrates = Array.isArray(mig.active_migrates)
      ? mig.active_migrates.map((item) => {
        const sched = intValue(item?.scheduled_height, 0);
        const age = sched > 0 ? Math.max(0, headHeight - sched) : intValue(item?.age_blocks, 0);
        return {
          ...item,
          age_blocks: age,
          overdue: sched > 0 && age >= signingPeriodBlocks
        };
      })
      : [];
    const overlaidPendingBatches = Array.isArray(mig.pending_batches)
      ? mig.pending_batches.map((batch) => {
        const bh = intValue(batch?.height, 0);
        const age = bh > 0 ? Math.max(0, headHeight - bh) : intValue(batch?.age_blocks, 0);
        const pruneHeight = intValue(batch?.prune_height, bh > 0 ? bh + stalePruneBlocks : 0);
        const blocksUntilPrune = pruneHeight > 0 ? Math.max(0, pruneHeight - headHeight) : 0;
        const pruneCountdown = pruneHeight > 0
          ? estimateTargetHeightCountdown({
            targetHeight: pruneHeight,
            currentHeight: headHeight,
            anchorTimeMs,
            secondsPerBlock
          })
          : null;
        return {
          ...batch,
          age_blocks: age,
          past_signing_window: age >= signingPeriodBlocks,
          blocks_until_prune: blocksUntilPrune,
          prune_eta_ms: pruneCountdown?.etaMs || 0
        };
      })
      : [];
    const overlaidUncreditedMigrates = Array.isArray(mig.uncredited_migrates)
      ? mig.uncredited_migrates.map((item) => {
        const rh = intValue(item?.round_height, 0);
        const age = rh > 0 ? Math.max(0, headHeight - rh) : intValue(item?.age_blocks, 0);
        return { ...item, age_blocks: age };
      })
      : [];
    const overlaidStalePendingCount = overlaidPendingBatches
      .filter((batch) => batch.past_signing_window)
      .reduce((sum, batch) => sum + intValue(batch.pending_count, 0), 0);

    return {
      ...model,
      height: headHeight,
      anchor_time_ms: anchorTimeMs,
      elapsed_blocks: elapsedBlocks,
      substage,
      steps: buildMigrationSteps({
        substage,
        activeVaultCount,
        rotationHeight,
        enteringCount: Array.isArray(model.validators?.entering) ? model.validators.entering.length : 0,
        leavingCount: Array.isArray(model.validators?.leaving) ? model.validators.leaving.length : 0,
        currentRound,
        progressPct: numberValue(mig.progress_pct, 0),
        hasSigningHaltOnRetiring,
        hasStalledChain
      }),
      migration: {
        ...mig,
        current_round: currentRound,
        next_round_height: nextRoundHeight,
        blocks_until_next_round: blocksUntilNextRound,
        next_round_eta_ms: nextRoundCountdown?.etaMs || 0,
        stale_pending_count: overlaidStalePendingCount,
        active_migrates: overlaidActiveMigrates,
        uncredited_migrates: overlaidUncreditedMigrates,
        pending_batches: overlaidPendingBatches
      }
    };
  }

  return {
    ...model,
    height: headHeight,
    anchor_time_ms: anchorTimeMs
  };
}
