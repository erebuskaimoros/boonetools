import { config } from '../lib/config.js';
import { withAdvisoryLock } from '../db/lock.js';
import { buildAndPublishReadModel, getReadModel } from './read-models.js';
import {
  BIFROST_SCANNER_PROVIDER,
  fetchRunebondProfileNames,
  fetchVanaheimexNodesBundle,
  isBifrostScannerInfo,
  isRunebondListings,
  mergeRunebondProfileNames
} from './bifrost-scanner.js';
import { notifyModelReady } from './live-events.js';
import { fetchMidgardChurns, fetchMidgardNetwork } from './midgard.js';
import { extractThorHeight, fetchThorchain } from './thornode.js';
import { loadLatestChainHead } from './chain-headers.js';

export const THORNODE_CORE_MODEL_KEY = 'thornode-core:v1';
export const THORNODE_CORE_SCHEMA_VERSION = 4;
export const THORNODE_CORE_TTL_MS = 45_000;
export const THORNODE_CORE_LOCK_KEY = 'boonetools:thornode-core';
export const TARGETED_THORNODE_CORE_FIELDS = Object.freeze([
  'lastblock',
  'mimir',
  'node_mimirs',
  'upgrade_proposals',
  'nodes',
  'brune_nodes',
  'version',
  'network',
  'inbound_addresses'
]);

const TARGETED_THORNODE_CORE_FIELD_SET = new Set(TARGETED_THORNODE_CORE_FIELDS);
const HEIGHT_VERIFIED_TARGETED_FIELDS = new Set([
  'mimir',
  'node_mimirs',
  'inbound_addresses'
]);

const THORNODE_CORE_RECOVERY_GAP_BLOCKS = 100;
const CHURN_BASELINE_CADENCE_MS = 3_600_000;
const CHURN_FAST_CADENCE_MS = 120_000;
const OPTIONAL_ERROR_BACKOFF_CAP_MS = 900_000;
export const MIMIR_DISAGREEMENT_COOLDOWN_MS = 30_000;
// Only truly auxiliary optional fields take the long cadence error backoff.
// Status/vote/pool core fields (lastblock, inbound_addresses, mimir, nodes,
// node_mimirs, pools, oracle_prices, network) retry as soon as provider
// cooldown clears so transient 429s never leave downstream read models stale.
const OPTIONAL_ERROR_BACKOFF_FIELDS = new Set([
  'brune_nodes',
  'bifrost_scanners',
  'rune_supply',
  'tcy_protocol_owned',
  'tcy_claim_module',
  'upgrade_proposals',
  'constants',
  'version',
  'midgard_network',
  'churns'
]);
export const BRUNE_CONTRACT_ADDRESS = 'thor1enhmz57mpn4umspa8hqgqwwqpe02q4hpqmqr0k2zftxr8fu3nxmqjy3tqx';
export const BRUNE_STATE_QUERY_PATH = `/cosmwasm/wasm/v1/contract/${BRUNE_CONTRACT_ADDRESS}/smart/eyJzdGF0ZSI6e319`;

export const THORNODE_CORE_FIELDS = Object.freeze([
  { key: 'lastblock', path: '/thorchain/lastblock', cadenceMs: 60_000, valid: lastblockValue, provider: 'thornode' },
  { key: 'inbound_addresses', path: '/thorchain/inbound_addresses', cadenceMs: 60_000, valid: Array.isArray, provider: 'thornode' },
  { key: 'mimir', path: '/thorchain/mimir', cadenceMs: 600_000, valid: objectValue, provider: 'thornode' },
  { key: 'rune_supply', path: '/cosmos/bank/v1beta1/supply/by_denom?denom=rune', cadenceMs: 300_000, valid: runeSupplyValue, provider: 'thornode' },
  { key: 'tcy_protocol_owned', path: '/thorchain/tcy_protocol_owned', cadenceMs: 600_000, valid: tcyProtocolOwnedValue, provider: 'thornode' },
  { key: 'tcy_claim_module', path: '/thorchain/balance/module/tcy_claim', cadenceMs: 600_000, valid: moduleBalanceValue, provider: 'thornode' },
  { key: 'node_mimirs', path: '/thorchain/mimir/nodes_all', cadenceMs: 600_000, valid: objectOrArray, provider: 'thornode' },
  { key: 'network', path: '/thorchain/network', cadenceMs: 120_000, valid: objectValue, provider: 'thornode' },
  { key: 'midgard_network', path: '/network', cadenceMs: CHURN_BASELINE_CADENCE_MS, valid: objectValue, provider: 'midgard' },
  { key: 'pools', path: '/thorchain/pools', cadenceMs: 120_000, valid: Array.isArray, provider: 'thornode' },
  { key: 'oracle_prices', path: '/thorchain/oracle/prices', cadenceMs: 120_000, valid: oraclePricesValue, provider: 'thornode' },
  { key: 'nodes', path: '/thorchain/nodes', cadenceMs: 300_000, valid: Array.isArray, provider: 'thornode' },
  { key: 'brune_nodes', path: BRUNE_STATE_QUERY_PATH, cadenceMs: 21_600_000, normalize: bruneNodesValue, valid: isBruneNodesValue, provider: 'thornode' },
  { key: 'upgrade_proposals', path: '/thorchain/upgrade_proposals', cadenceMs: 1_800_000, normalize: upgradeProposalsValue, valid: Array.isArray, provider: 'thornode' },
  { key: 'bifrost_scanners', path: '/api/nodesInfo', cadenceMs: 300_000, valid: isBifrostScannerInfo, provider: BIFROST_SCANNER_PROVIDER },
  { key: 'constants', path: '/thorchain/constants', cadenceMs: 1_800_000, valid: objectValue, provider: 'thornode' },
  { key: 'version', path: '/thorchain/version', cadenceMs: 1_800_000, valid: objectValue, provider: 'thornode' },
  { key: 'churns', path: '/churns', cadenceMs: CHURN_BASELINE_CADENCE_MS, valid: Array.isArray, provider: 'midgard' }
]);

const THORNODE_CORE_FIELD_BY_KEY = new Map(THORNODE_CORE_FIELDS.map((field) => [field.key, field]));

function objectValue(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function lastblockValue(value) {
  const height = extractThorHeight(value);
  return Array.isArray(value) && Number.isSafeInteger(height) && height > 0;
}

async function knownChainHeight(options) {
  if (!options.loadLatestChainHead && !options.client?.query) return 0;
  try {
    const head = await (options.loadLatestChainHead || loadLatestChainHead)(options.client);
    const height = Number(head?.height);
    return Number.isSafeInteger(height) && height > 0 ? height : 0;
  } catch {
    // Header storage is an additional watermark. The last-good REST head still
    // protects against regression when that optional read is unavailable.
    return 0;
  }
}

function resolveThorNodeProviderMode(options = {}) {
  return options.providerMode ?? config.thornodeCoreProviderMode ?? 'fallback';
}

export function extractCosmosBlockHeight(response) {
  let raw = null;
  if (typeof response?.headers?.get === 'function') {
    raw = response.headers.get('grpc-metadata-x-cosmos-block-height');
  } else if (response?.headers && typeof response.headers === 'object') {
    for (const [key, value] of Object.entries(response.headers)) {
      if (String(key).toLowerCase() === 'grpc-metadata-x-cosmos-block-height') {
        raw = value;
        break;
      }
    }
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function createStaleHeightError(detail) {
  return Object.assign(new Error(detail), {
    skipProvider: true,
    staleResponseHeight: true
  });
}

function orderedFallbackBases(primaryBase, configuredBases) {
  const all = Array.isArray(configuredBases) && configuredBases.length > 0
    ? configuredBases
    : config.thornodeUrls;
  const ordered = [];
  if (primaryBase) ordered.push(primaryBase);
  for (const base of all || []) {
    if (base && !ordered.includes(base)) ordered.push(base);
  }
  return ordered;
}

function buildFieldFetchOptions(field, {
  thorSource,
  thornodeBases,
  providerMode,
  client,
  sharedCooldown,
  requiredHeight = 0,
  onStaleRejected = null,
  onResponseHeight = null
}) {
  const verifyHeight = requiredHeight > 0 && HEIGHT_VERIFIED_TARGETED_FIELDS.has(field.key);
  const bases = verifyHeight && thorSource?.base
    ? orderedFallbackBases(thorSource.base, thornodeBases)
    : (thorSource?.base ? [thorSource.base] : thornodeBases);
  return {
    bases,
    providerMode,
    cooldownClient: client,
    sharedCooldown,
    validateResponse: (candidate, context = {}) => {
      const normalized = field.normalize ? field.normalize(candidate) : candidate;
      if (!field.valid(normalized)) {
        return `Invalid ${field.path} response`;
      }
      const headerHeight = extractCosmosBlockHeight(context?.response);
      if (!verifyHeight) {
        if (headerHeight > 0) onResponseHeight?.(headerHeight);
        return null;
      }
      const isFallbackProvider = Boolean(
        thorSource?.base
        && context?.base
        && context.base !== thorSource.base
      );
      if (isFallbackProvider) {
        // Fallback away from the /lastblock-verified source is only permitted
        // when the fallback proves its own response height >= requiredHeight.
        if (headerHeight < requiredHeight) {
          onStaleRejected?.(field.key, headerHeight, context.base);
          return createStaleHeightError(
            `Fallback THORNode ${field.path} response height (${headerHeight || 'missing'}) is behind required height ${requiredHeight}`
          );
        }
        if (headerHeight > 0) onResponseHeight?.(headerHeight);
        return null;
      }
      if (headerHeight > 0 && headerHeight < requiredHeight) {
        onStaleRejected?.(field.key, headerHeight, context?.base || thorSource?.base || '');
        return createStaleHeightError(
          `THORNode ${field.path} response height (${headerHeight}) is behind required height ${requiredHeight}`
        );
      }
      if (headerHeight > 0) onResponseHeight?.(headerHeight);
      return null;
    },
    ...(verifyHeight && thorSource?.base
      ? {
        shouldStop: (error, context = {}) => Boolean(
          context?.base === thorSource.base && !error?.staleResponseHeight
        )
      }
      : {})
  };
}

export function buildThorNodeCoreRevision(model, height = null) {
  if (!model) return null;
  const payload = model.payload || model;
  const generatedAt = model.generatedAt || payload?.as_of || null;
  if (!generatedAt) return null;
  const resolvedHeight = Number(height)
    || (lastblockValue(payload?.lastblock) ? extractThorHeight(payload.lastblock) : 0);
  const suffix = model.runId
    ? `#${model.runId}`
    : (model.etag ? `#${String(model.etag).replace(/^"|"$/g, '').slice(0, 12)}` : '');
  return `${generatedAt}#${resolvedHeight}${suffix}`;
}

async function resolveNotifyClient(options = {}) {
  if (options.notifyClient !== undefined) return options.notifyClient;
  if (options.client && typeof options.client.query === 'function') return options.client;
  if (options.lockRunner || options.publish) return null;
  const { pool } = await import('../db/pool.js');
  return pool;
}

async function emitCoreModelReady(options, { revision, height, committedAt, refreshedFields, observedSourceHeight }) {
  if (options.notify === false || !revision) return null;
  const notifyFn = options.notifyModelReady || notifyModelReady;
  const notifyClient = await resolveNotifyClient(options);
  if (!notifyClient && !options.notifyModelReady) return null;
  return notifyFn(notifyClient, {
    model: THORNODE_CORE_MODEL_KEY,
    revision,
    height,
    committedAt,
    meta: {
      refreshedFields,
      observedSourceHeight
    }
  });
}

async function selectThorNodeSource(fetchThor, options, minimumHeight) {
  let base = null;
  const providerMode = resolveThorNodeProviderMode(options);
  const validate = (value, context = {}) => {
    if (!lastblockValue(value)) return 'Invalid /thorchain/lastblock response';
    const height = extractThorHeight(value);
    if (height < minimumHeight) {
      return `THORNode provider is behind the known chain head (${height} < ${minimumHeight})`;
    }
    base = context.base || base;
    return null;
  };
  const lastblock = await fetchThor('/thorchain/lastblock', {
    bases: options.thornodeBases,
    providerMode,
    cooldownClient: options.client,
    sharedCooldown: options.sharedCooldown,
    validateResponse: validate
  });
  // Injected fetchers need not implement the transport's validation hook.
  const invalid = validate(lastblock);
  if (invalid) throw new Error(invalid);
  return { base, lastblock, observedHeight: extractThorHeight(lastblock) };
}

// THORNode answers null when no upgrade is proposed; store that as an empty list.
function upgradeProposalsValue(value) {
  if (value === null) return [];
  return Array.isArray(value?.upgrade_proposals) ? value.upgrade_proposals : value;
}

function objectOrArray(value) {
  return objectValue(value) || Array.isArray(value);
}

function oraclePricesValue(value) {
  return objectValue(value)
    && Array.isArray(value.prices)
    && value.prices.some((row) => {
      const symbol = String(row?.symbol || '').trim();
      const price = Number(row?.price);
      return symbol && Number.isFinite(price) && price > 0;
    });
}

function runeSupplyValue(value) {
  return objectValue(value)
    && value.amount?.denom === 'rune'
    && /^\d+$/.test(String(value.amount?.amount || ''));
}

function tcyProtocolOwnedValue(value) {
  return objectValue(value)
    && /^\d+$/.test(String(value.amount ?? ''));
}

function moduleBalanceValue(value) {
  return objectValue(value)
    && Array.isArray(value.coins);
}

function bruneNodesValue(value) {
  const state = value?.data && typeof value.data === 'object' ? value.data : value;
  const rawNodes = Array.isArray(state?.nodes?.nodes)
    ? state.nodes.nodes
    : (Array.isArray(state?.nodes) ? state.nodes : null);
  if (!rawNodes) return null;
  const nodes = [];
  for (const row of rawNodes) {
    const addr = String(row?.addr || row?.node_address || '').trim();
    if (!addr) continue;
    nodes.push({
      addr,
      bond: String(row?.bond ?? '0'),
      capacity: String(row?.capacity ?? '0'),
      fee: String(row?.fee ?? '0'),
      weight: String(row?.weight ?? '0'),
      status: String(row?.status || '').trim(),
      is_leaving: Boolean(row?.is_leaving)
    });
  }
  return {
    contract: BRUNE_CONTRACT_ADDRESS,
    minted: String(state?.minted ?? '0'),
    bond: String(state?.nodes?.bond ?? state?.bond ?? '0'),
    capacity: String(state?.nodes?.capacity ?? state?.capacity ?? '0'),
    nodes
  };
}

function isBruneNodesValue(value) {
  return objectValue(value) && Array.isArray(value.nodes);
}

function timestampMs(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function message(error) {
  return error?.message || String(error || 'unknown provider error');
}

function previousPayload(modelOrPayload) {
  if (modelOrPayload?.payload && typeof modelOrPayload.payload === 'object') {
    return modelOrPayload.payload;
  }
  return modelOrPayload && typeof modelOrPayload === 'object' ? modelOrPayload : null;
}

function mimirNumber(mimir, key) {
  if (!mimir || typeof mimir !== 'object') return 0;
  const entry = Object.entries(mimir).find(([candidate]) => candidate.toUpperCase() === key);
  const value = Number(entry?.[1]);
  return Number.isFinite(value) ? value : 0;
}

function buildMimirUpperMap(mimir) {
  const map = new Map();
  if (!objectValue(mimir)) return map;
  for (const [key, value] of Object.entries(mimir)) {
    const normalized = String(key || '').trim().toUpperCase();
    if (!normalized) continue;
    const numeric = Number(value);
    map.set(normalized, Number.isFinite(numeric) ? numeric : 0);
  }
  return map;
}

function isHeightMimirActiveInMap(mimirByKey, key, height) {
  const value = mimirByKey.get(key) || 0;
  return value > 0 && height > 0 && value <= height;
}

/**
 * Detect disagreement between a freshly fetched `/thorchain/inbound_addresses`
 * array and cached `/thorchain/mimir` flags (mirroring THORNode's
 * `queryInboundAddresses` / `keeper_halt.go`).
 */
export function hasInboundMimirHaltDisagreement(inboundAddresses, mimir, currentHeight) {
  if (!Array.isArray(inboundAddresses) || inboundAddresses.length === 0) return false;
  if (!objectValue(mimir)) return false;
  const height = Number(currentHeight) || 0;
  if (height <= 0) return false;

  const mimirByKey = buildMimirUpperMap(mimir);
  const nodePauseUntil = mimirByKey.get('NODEPAUSECHAINGLOBAL') || 0;
  const globalChainHalt = isHeightMimirActiveInMap(mimirByKey, 'HALTCHAINGLOBAL', height)
    || nodePauseUntil >= height;
  const globalTradingHalt = isHeightMimirActiveInMap(mimirByKey, 'HALTTRADING', height);
  const globalLpPaused = isHeightMimirActiveInMap(mimirByKey, 'PAUSELP', height);

  for (const inbound of inboundAddresses) {
    const chain = String(inbound?.chain || '').trim().toUpperCase();
    if (!chain) continue;

    const chainHalted = globalChainHalt
      || isHeightMimirActiveInMap(mimirByKey, `HALT${chain}CHAIN`, height)
      || isHeightMimirActiveInMap(mimirByKey, `SOLVENCYHALT${chain}CHAIN`, height);
    const chainTradingPaused = chainHalted
      || isHeightMimirActiveInMap(mimirByKey, `HALT${chain}TRADING`, height);
    const chainLpPaused = globalLpPaused
      || isHeightMimirActiveInMap(mimirByKey, `PAUSELP${chain}`, height);

    if (typeof inbound.chain_trading_paused === 'boolean' && inbound.chain_trading_paused !== chainTradingPaused) {
      return true;
    }
    if (typeof inbound.global_trading_paused === 'boolean' && inbound.global_trading_paused !== globalTradingHalt) {
      return true;
    }
    if (typeof inbound.chain_lp_actions_paused === 'boolean' && inbound.chain_lp_actions_paused !== chainLpPaused) {
      return true;
    }
    if (
      typeof inbound.halted === 'boolean'
      && typeof inbound.chain_trading_paused !== 'boolean'
      && typeof inbound.global_trading_paused !== 'boolean'
      && inbound.halted !== (globalTradingHalt || chainTradingPaused)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Return sorted uppercase Mimir keys whose effective values differ between
 * two `/thorchain/mimir` payloads, or `null` if either payload is unavailable.
 */
export function diffMimirKeys(previousMimir, nextMimir) {
  if (!objectValue(previousMimir) || !objectValue(nextMimir)) return null;
  const prevByUpper = new Map();
  for (const [key, value] of Object.entries(previousMimir)) {
    const normalized = String(key || '').trim().toUpperCase();
    if (normalized) prevByUpper.set(normalized, String(value ?? ''));
  }
  const nextByUpper = new Map();
  for (const [key, value] of Object.entries(nextMimir)) {
    const normalized = String(key || '').trim().toUpperCase();
    if (normalized) nextByUpper.set(normalized, String(value ?? ''));
  }
  const changed = [];
  const allKeys = new Set([...prevByUpper.keys(), ...nextByUpper.keys()]);
  for (const key of allKeys) {
    if (prevByUpper.get(key) !== nextByUpper.get(key)) {
      changed.push(key);
    }
  }
  return changed.sort();
}

function isChurnPaused(mimir, height) {
  const halt = mimirNumber(mimir, 'HALTCHURNING');
  return halt === 1 || (halt > 1 && height > 0 && height >= halt);
}

function churnSignals(source, currentHeight) {
  const migrating = source?.network?.vaults_migrating === true;
  const churnInterval = mimirNumber(source?.mimir, 'CHURNINTERVAL');
  const activeNodes = (Array.isArray(source?.nodes) ? source.nodes : []).filter((node) => node?.status === 'Active');
  const maxActiveStatusSince = activeNodes.reduce((max, node) => Math.max(max, Number(node?.status_since) || 0), 0);
  const latestChurnHeight = (Array.isArray(source?.churns) ? source.churns : [])
    .reduce((max, row) => Math.max(max, Number(row?.height) || 0), 0);
  const nextChurnHeight = Number(source?.midgard_network?.nextChurnHeight ?? source?.midgard_network?.next_churn_height) || 0;
  return {
    migrating,
    churnInterval,
    maxActiveStatusSince,
    latestChurnHeight,
    nextChurnHeight,
    paused: isChurnPaused(source?.mimir, currentHeight),
    currentHeight
  };
}

function needsFastChurnRefresh(field, previous, signals) {
  if (field.key !== 'midgard_network' && field.key !== 'churns') return false;
  const priorMeta = previous?.field_meta?.[field.key] || {};
  const migrationActiveOrFlipped = signals.migrating || priorMeta.vaults_migrating === true;
  const intervalChanged = signals.churnInterval > 0
    && Number(priorMeta.churn_interval) > 0
    && signals.churnInterval !== Number(priorMeta.churn_interval);
  const targetReached = !signals.paused && signals.nextChurnHeight > 0 && signals.currentHeight >= signals.nextChurnHeight;
  const newerActiveChurn = signals.latestChurnHeight > 0 && signals.maxActiveStatusSince > signals.latestChurnHeight;
  return migrationActiveOrFlipped || intervalChanged || targetReached || newerActiveChurn;
}

function isInOptionalErrorBackoff(field, previous, nowMs) {
  if (!OPTIONAL_ERROR_BACKOFF_FIELDS.has(field.key)) return false;
  const meta = previous?.field_meta?.[field.key];
  if (!meta || (meta.status !== 'error' && meta.status !== 'reused')) return false;
  const lastErrorAt = timestampMs(meta.last_error_at);
  if (lastErrorAt <= 0 || lastErrorAt > nowMs) return false;
  const fetchedAt = timestampMs(meta.fetched_at);
  if (fetchedAt > lastErrorAt) return false;
  const backoffMs = Math.min(field.cadenceMs, OPTIONAL_ERROR_BACKOFF_CAP_MS);
  return (nowMs - lastErrorAt) < backoffMs;
}

function isDue(field, previous, nowMs, signals = null) {
  if (isInOptionalErrorBackoff(field, previous, nowMs)) return false;
  if (!previous || !Object.prototype.hasOwnProperty.call(previous, field.key)) return true;
  if (!field.valid(previous[field.key])) return true;
  const fetchedAt = timestampMs(previous?.field_meta?.[field.key]?.fetched_at);
  if (fetchedAt <= 0) return true;
  const elapsed = nowMs - fetchedAt;
  if (elapsed >= field.cadenceMs) return true;
  if (signals && elapsed >= CHURN_FAST_CADENCE_MS && needsFastChurnRefresh(field, previous, signals)) {
    return true;
  }
  return false;
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

export function coreSnapshotValue(snapshot, key, fallback = null) {
  const payload = previousPayload(snapshot);
  return payload && Object.prototype.hasOwnProperty.call(payload, key)
    ? payload[key]
    : fallback;
}

export function isThorNodeCoreSnapshotStale(snapshot, requiredFields = []) {
  const payload = previousPayload(snapshot);
  if (!payload || snapshot?.stale || payload.stale) return true;
  if (!payload.field_meta || requiredFields.length === 0) return false;
  return requiredFields.some((key) => {
    const status = payload.field_meta[key]?.status;
    return !Object.prototype.hasOwnProperty.call(payload, key)
      || status === 'reused'
      || status === 'error';
  });
}

/**
 * Checks whether an individual cached field in `thornode-core:v1` is valid and
 * recent enough to reuse, even if the outer 45s snapshot TTL or an unrelated
 * field (such as `lastblock` or `brune_nodes`) caused the envelope to be stale.
 */
export function isThorNodeCoreFieldUsable(snapshot, fieldKey, options = {}) {
  const payload = previousPayload(snapshot);
  const field = THORNODE_CORE_FIELD_BY_KEY.get(fieldKey);
  if (!payload || !field) return false;
  if (!Object.prototype.hasOwnProperty.call(payload, fieldKey) || !field.valid(payload[fieldKey])) {
    return false;
  }
  const meta = payload.field_meta?.[fieldKey];
  if (!meta) return !snapshot?.stale && !payload.stale;
  if (meta.status === 'error') return false;
  const fetchedAt = timestampMs(meta.fetched_at);
  if (fetchedAt <= 0) {
    return !snapshot?.stale && !payload.stale && meta.status !== 'reused';
  }
  const nowMs = typeof options.now === 'function'
    ? options.now().getTime()
    : (Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now());
  const defaultMaxAgeMs = Math.max(field.cadenceMs * 2, 10 * 60 * 1000);
  const maxAgeMs = Number(options.maxAgeMs) > 0 ? Number(options.maxAgeMs) : defaultMaxAgeMs;
  return (nowMs - fetchedAt) <= maxAgeMs;
}

export async function buildThorNodeCoreSnapshot(options = {}) {
  const now = typeof options.now === 'function' ? options.now() : new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const previous = previousPayload(options.previousSnapshot);
  const previousHeight = lastblockValue(previous?.lastblock) ? extractThorHeight(previous.lastblock) : 0;
  const knownHeight = await knownChainHeight(options);
  // The independently sampled RPC head may lead REST by a couple of blocks.
  // Never allow a regression relative to the last accepted REST response.
  const minimumHeight = Math.max(previousHeight, knownHeight - 2);
  const refreshThorFields = previous && (
    previous.schema_version !== THORNODE_CORE_SCHEMA_VERSION
    // Repair a previously poisoned cache immediately without defeating the
    // field cadences for ordinary advances between 15-second snapshots.
    || knownHeight - previousHeight > THORNODE_CORE_RECOVERY_GAP_BLOCKS
  );
  const dueFields = THORNODE_CORE_FIELDS.filter((field) => (
    (refreshThorFields && field.provider === 'thornode') || isDue(field, previous, nowMs)
  ));
  const fetchThor = options.fetchThorchain || fetchThorchain;
  const fetchChurns = options.fetchMidgardChurns || fetchMidgardChurns;
  const fetchNetwork = options.fetchMidgardNetwork || fetchMidgardNetwork;
  const fetchScanners = options.fetchBifrostScannerInfo || null;
  const fetchRunebondProfiles = options.fetchRunebondProfileNames || fetchRunebondProfileNames;
  let freshRunebondListings = null;
  const providerMode = resolveThorNodeProviderMode(options);
  let thorSource = null;
  let thorSourceError = null;
  if (dueFields.some((field) => field.provider === 'thornode')) {
    const headField = THORNODE_CORE_FIELDS.find((field) => field.key === 'lastblock');
    if (!dueFields.includes(headField)) dueFields.unshift(headField);
    try {
      thorSource = await selectThorNodeSource(fetchThor, options, minimumHeight);
    } catch (error) {
      thorSourceError = error;
    }
  }
  const observedSourceHeight = thorSource?.observedHeight || 0;
  const currentHeight = Math.max(
    observedSourceHeight,
    previousHeight,
    knownHeight
  );
  const preFetchSignals = churnSignals(previous, currentHeight);
  for (const field of THORNODE_CORE_FIELDS) {
    if (field.provider === 'midgard' && !dueFields.includes(field) && isDue(field, previous, nowMs, preFetchSignals)) {
      dueFields.push(field);
    }
  }
  const results = await mapWithConcurrency(
    dueFields,
    Math.max(1, Math.trunc(Number(options.concurrency) || 3)),
    async (field) => {
      try {
        if (field.provider === 'thornode' && thorSourceError) throw thorSourceError;
        const value = field.provider === 'midgard'
          ? field.key === 'churns'
            ? await fetchChurns({ cooldownClient: options.client })
            : await fetchNetwork({ cooldownClient: options.client })
          : field.provider === BIFROST_SCANNER_PROVIDER
            ? (fetchScanners
              ? await fetchScanners({ cooldownClient: options.client })
              : await fetchVanaheimexNodesBundle({ cooldownClient: options.client }).then(async (bundle) => {
                let listings = bundle.runebond;
                if (Array.isArray(listings) && listings.length > 0) {
                  const namesByNode = await fetchRunebondProfiles({ cooldownClient: options.client }).catch(() => null);
                  listings = mergeRunebondProfileNames(listings, namesByNode, previous?.runebond_nodes);
                }
                freshRunebondListings = listings;
                return bundle.scanners;
              }))
            : field.key === 'lastblock'
              ? thorSource.lastblock
              : (field.normalize || ((value) => value))(await fetchThor(field.path, {
                // A healthy head from one source cannot validate another
                // source's Mimir, nodes, or inbound state after fallback.
                bases: thorSource.base ? [thorSource.base] : options.thornodeBases,
                providerMode,
                cooldownClient: options.client,
                sharedCooldown: options.sharedCooldown,
                validateResponse: (value) => field.valid(field.normalize ? field.normalize(value) : value)
                  ? null : `Invalid ${field.path} response`
              }));
        if (!field.valid(value)) throw new Error(`Invalid ${field.path} response`);
        return { field, ok: true, value };
      } catch (error) {
        return { field, ok: false, error: message(error) };
      }
    }
  );

  const payload = {
    schema_version: THORNODE_CORE_SCHEMA_VERSION,
    source: { live: 'thornode', churns: 'midgard', scanner: BIFROST_SCANNER_PROVIDER },
    as_of: nowIso,
    field_meta: { ...(previous?.field_meta || {}) },
    errors: {},
    warnings: []
  };
  for (const field of THORNODE_CORE_FIELDS) {
    if (previous
      && Object.prototype.hasOwnProperty.call(previous, field.key)
      && field.valid(previous[field.key])) {
      payload[field.key] = previous[field.key];
      if (!dueFields.includes(field) && payload.field_meta[field.key]) {
        const priorStatus = payload.field_meta[field.key].status;
        payload.field_meta[field.key] = {
          ...payload.field_meta[field.key],
          status: priorStatus === 'reused' ? 'reused' : 'cached'
        };
      }
    }
  }

  for (const result of results) {
    const priorMeta = payload.field_meta[result.field.key] || {};
    if (result.ok) {
      payload[result.field.key] = result.value;
      payload.field_meta[result.field.key] = {
        provider: result.field.provider,
        cadence_ms: result.field.cadenceMs,
        fetched_at: nowIso,
        status: 'fresh',
        ...(result.field.provider === 'thornode' && observedSourceHeight > 0
          ? { observed_source_height: observedSourceHeight }
          : {})
      };
    } else {
      const reused = Object.prototype.hasOwnProperty.call(payload, result.field.key);
      payload.field_meta[result.field.key] = {
        ...priorMeta,
        provider: result.field.provider,
        cadence_ms: result.field.cadenceMs,
        status: reused ? 'reused' : 'error',
        last_error_at: nowIso,
        error: result.error
      };
      payload.errors[result.field.key] = result.error;
      payload.warnings.push(`${result.field.key}: ${result.error}${reused ? '; reused last successful value' : ''}`);
    }
  }

  const inboundRefreshed = results.some((result) => result.field.key === 'inbound_addresses' && result.ok);
  const mimirField = THORNODE_CORE_FIELD_BY_KEY.get('mimir');
  const mimirMeta = payload.field_meta.mimir || {};
  const mimirAgeMs = nowMs - timestampMs(mimirMeta.fetched_at);
  if (
    inboundRefreshed
    && mimirField
    && mimirMeta.status !== 'fresh'
    && thorSource
    && !thorSourceError
    && mimirAgeMs >= MIMIR_DISAGREEMENT_COOLDOWN_MS
    && hasInboundMimirHaltDisagreement(payload.inbound_addresses, payload.mimir, currentHeight)
  ) {
    try {
      let reconcileResponseHeight = 0;
      const reconciledMimir = await fetchThor(mimirField.path, buildFieldFetchOptions(mimirField, {
        thorSource,
        thornodeBases: options.thornodeBases,
        providerMode,
        client: options.client,
        sharedCooldown: options.sharedCooldown,
        requiredHeight: observedSourceHeight,
        onResponseHeight: (height) => { reconcileResponseHeight = height; }
      }));
      if (!mimirField.valid(reconciledMimir)) {
        throw new Error(`Invalid ${mimirField.path} response`);
      }
      payload.mimir = reconciledMimir;
      payload.field_meta.mimir = {
        provider: mimirField.provider,
        cadence_ms: mimirField.cadenceMs,
        fetched_at: nowIso,
        status: 'fresh',
        refresh_reason: 'inbound_halt_disagreement',
        ...(observedSourceHeight > 0 ? { observed_source_height: observedSourceHeight } : {}),
        ...(reconcileResponseHeight > 0 ? { response_height: reconcileResponseHeight } : {})
      };
      delete payload.errors.mimir;
    } catch (error) {
      const errText = message(error);
      payload.field_meta.mimir = {
        ...mimirMeta,
        provider: mimirField.provider,
        cadence_ms: mimirField.cadenceMs,
        status: Object.prototype.hasOwnProperty.call(payload, 'mimir') ? 'reused' : 'error',
        last_error_at: nowIso,
        error: errText
      };
      payload.errors.mimir = errText;
      payload.warnings.push(`mimir: ${errText}; reused last successful value`);
    }
  }

  const observedChurnInterval = mimirNumber(payload.mimir, 'CHURNINTERVAL') || null;
  const observedMigrating = payload.network?.vaults_migrating === true;
  for (const key of ['midgard_network', 'churns']) {
    if (payload.field_meta[key]?.status === 'fresh') {
      payload.field_meta[key] = {
        ...payload.field_meta[key],
        churn_interval: observedChurnInterval,
        vaults_migrating: observedMigrating
      };
    }
  }

  if (isRunebondListings(freshRunebondListings)) {
    payload.runebond_nodes = freshRunebondListings;
  } else if (isRunebondListings(previous?.runebond_nodes)) {
    payload.runebond_nodes = previous.runebond_nodes;
  }

  const missing = THORNODE_CORE_FIELDS
    .filter((field) => !Object.prototype.hasOwnProperty.call(payload, field.key))
    .map((field) => field.key);
  const requiredStatusFields = ['lastblock', 'inbound_addresses', 'mimir', 'nodes'];
  const missingRequired = requiredStatusFields.filter((key) => missing.includes(key));
  const dueThor = results.filter((result) => result.field.provider === 'thornode');
  const thorRefreshSucceeded = dueThor.some((result) => result.ok);
  const thorRefreshFailed = dueThor.some((result) => !result.ok);

  if (missingRequired.length > 0) {
    throw new Error(`THORNode core snapshot missing required fields: ${missingRequired.join(', ')}`);
  }

  payload.partial = payload.warnings.length > 0 || missing.length > 0;
  // A cycle in which every due THORNode call fails is provider-total failure,
  // even if Midgard succeeds or older field values remain usable.
  payload.stale = dueThor.length > 0 && thorRefreshFailed && !thorRefreshSucceeded;
  payload.missing_fields = missing;

  const fetchedTimes = Object.values(payload.field_meta)
    .map((meta) => timestampMs(meta?.fetched_at))
    .filter((value) => value > 0);
  payload.source_updated_at = fetchedTimes.length
    ? new Date(Math.max(...fetchedTimes)).toISOString()
    : null;

  return payload;
}

function normalizeTargetedForceFields(forceFields) {
  const raw = typeof forceFields === 'string'
    ? [forceFields]
    : (Array.isArray(forceFields) ? forceFields : Array.from(forceFields || []));
  const requestedSet = new Set();
  for (const item of raw) {
    const key = String(item || '').trim();
    if (TARGETED_THORNODE_CORE_FIELD_SET.has(key)) {
      requestedSet.add(key);
    }
  }
  if (requestedSet.size === 0) return [];
  requestedSet.add('lastblock');
  const fields = [];
  const headField = THORNODE_CORE_FIELDS.find((field) => field.key === 'lastblock');
  if (headField) fields.push(headField);
  for (const field of THORNODE_CORE_FIELDS) {
    if (field.provider !== 'thornode') continue;
    if (field.key === 'lastblock') continue;
    if (requestedSet.has(field.key)) fields.push(field);
  }
  return fields;
}

/**
 * Targeted THORNode-only field refresh (B4, H7).
 *
 * Explicitly bypasses the "all due fields" and Midgard fast-churn branches so
 * event-driven refreshes NEVER trigger Midgard (`midgard_network` / `churns`)
 * or Bifrost scanner calls, and reports exact per-field refresh vs reuse/error
 * outcomes so callers retain dirtiness on skips or partial failures.
 */
export async function buildTargetedThorNodeCoreSnapshot(options = {}) {
  const targetFields = normalizeTargetedForceFields(options.forceFields);
  const previous = previousPayload(options.previousSnapshot);
  const previousHeight = lastblockValue(previous?.lastblock) ? extractThorHeight(previous.lastblock) : 0;

  if (targetFields.length === 0) {
    return {
      payload: null,
      height: previousHeight,
      observedSourceHeight: 0,
      refreshedFields: [],
      reusedFields: [],
      failedFields: [],
      staleRejectedFields: [],
      changedMimirKeys: null,
      mimir: null,
      thorSourceError: null
    };
  }

  const now = typeof options.now === 'function' ? options.now() : new Date();
  const nowIso = now.toISOString();
  const knownHeight = await knownChainHeight(options);
  const requestedMinHeight = Math.max(0, Math.trunc(Number(options.minimumHeight) || 0));
  const minimumHeight = Math.max(previousHeight, knownHeight - 2, requestedMinHeight);
  const requiredFieldHeight = requestedMinHeight > 0
    ? Math.max(previousHeight, requestedMinHeight)
    : 0;
  const fetchThor = options.fetchThorchain || fetchThorchain;
  const providerMode = resolveThorNodeProviderMode(options);

  let thorSource = null;
  let thorSourceError = null;
  try {
    thorSource = await selectThorNodeSource(fetchThor, options, minimumHeight);
  } catch (error) {
    thorSourceError = error;
  }

  const observedSourceHeight = thorSource?.observedHeight || 0;
  const results = await mapWithConcurrency(
    targetFields,
    Math.max(1, Math.trunc(Number(options.concurrency) || 3)),
    async (field) => {
      let staleRejected = false;
      let responseHeight = 0;
      try {
        if (thorSourceError) throw thorSourceError;
        const value = field.key === 'lastblock'
          ? thorSource.lastblock
          : (field.normalize || ((candidate) => candidate))(await fetchThor(field.path, buildFieldFetchOptions(field, {
            thorSource,
            thornodeBases: options.thornodeBases,
            providerMode,
            client: options.client,
            sharedCooldown: options.sharedCooldown,
            requiredHeight: requiredFieldHeight,
            onStaleRejected: () => { staleRejected = true; },
            onResponseHeight: (height) => { responseHeight = height; }
          })));
        if (!field.valid(value)) throw new Error(`Invalid ${field.path} response`);
        return { field, ok: true, value, responseHeight, staleRejected: false };
      } catch (error) {
        return {
          field,
          ok: false,
          error: message(error),
          responseHeight: 0,
          staleRejected: staleRejected || Boolean(error?.staleResponseHeight)
        };
      }
    }
  );

  const targetKeySet = new Set(targetFields.map((field) => field.key));
  const payload = {
    schema_version: THORNODE_CORE_SCHEMA_VERSION,
    source: { live: 'thornode', churns: 'midgard', scanner: BIFROST_SCANNER_PROVIDER },
    as_of: nowIso,
    field_meta: { ...(previous?.field_meta || {}) },
    errors: { ...(previous?.errors && typeof previous.errors === 'object' ? previous.errors : {}) },
    warnings: []
  };

  for (const field of THORNODE_CORE_FIELDS) {
    if (previous
      && Object.prototype.hasOwnProperty.call(previous, field.key)
      && field.valid(previous[field.key])) {
      payload[field.key] = previous[field.key];
      if (!targetKeySet.has(field.key) && payload.field_meta[field.key]) {
        const priorStatus = payload.field_meta[field.key].status;
        payload.field_meta[field.key] = {
          ...payload.field_meta[field.key],
          status: priorStatus === 'fresh' ? 'cached' : priorStatus
        };
      }
    }
  }

  const refreshedFields = [];
  const reusedFields = [];
  const failedFields = [];
  const staleRejectedFields = [];

  for (const result of results) {
    const key = result.field.key;
    const priorMeta = payload.field_meta[key] || {};
    if (result.ok) {
      payload[key] = result.value;
      payload.field_meta[key] = {
        provider: result.field.provider,
        cadence_ms: result.field.cadenceMs,
        fetched_at: nowIso,
        status: 'fresh',
        ...(observedSourceHeight > 0 ? { observed_source_height: observedSourceHeight } : {}),
        ...(result.responseHeight > 0 ? { response_height: result.responseHeight } : {})
      };
      delete payload.errors[key];
      refreshedFields.push(key);
    } else {
      const reused = Object.prototype.hasOwnProperty.call(payload, key);
      payload.field_meta[key] = {
        ...priorMeta,
        provider: result.field.provider,
        cadence_ms: result.field.cadenceMs,
        status: reused ? 'reused' : 'error',
        last_error_at: nowIso,
        error: result.error
      };
      payload.errors[key] = result.error;
      failedFields.push(key);
      if (result.staleRejected) staleRejectedFields.push(key);
      if (reused) reusedFields.push(key);
    }
  }

  for (const [errorKey, errorText] of Object.entries(payload.errors)) {
    const reused = Object.prototype.hasOwnProperty.call(payload, errorKey);
    payload.warnings.push(`${errorKey}: ${errorText}${reused ? '; reused last successful value' : ''}`);
  }

  if (isRunebondListings(previous?.runebond_nodes)) {
    payload.runebond_nodes = previous.runebond_nodes;
  }

  const missing = THORNODE_CORE_FIELDS
    .filter((field) => !Object.prototype.hasOwnProperty.call(payload, field.key))
    .map((field) => field.key);
  payload.partial = payload.warnings.length > 0 || missing.length > 0;
  payload.stale = refreshedFields.length === 0;
  payload.missing_fields = missing;

  const fetchedTimes = Object.values(payload.field_meta)
    .map((meta) => timestampMs(meta?.fetched_at))
    .filter((value) => value > 0);
  payload.source_updated_at = fetchedTimes.length
    ? new Date(Math.max(...fetchedTimes)).toISOString()
    : null;

  const height = lastblockValue(payload.lastblock) ? extractThorHeight(payload.lastblock) : previousHeight;
  const changedMimirKeys = refreshedFields.includes('mimir')
    ? diffMimirKeys(previous?.mimir, payload.mimir)
    : null;
  const mimir = refreshedFields.includes('mimir') ? payload.mimir : null;
  return {
    payload,
    height,
    observedSourceHeight,
    refreshedFields,
    reusedFields,
    failedFields,
    staleRejectedFields,
    changedMimirKeys,
    mimir,
    thorSourceError
  };
}

export async function refreshThorNodeCoreFields(options = {}) {
  const targetFields = normalizeTargetedForceFields(options.forceFields);
  if (targetFields.length === 0) {
    return {
      ok: true,
      skipped: true,
      committed: false,
      reason: 'no_requested_fields',
      revision: null,
      height: 0,
      observedSourceHeight: 0,
      refreshedFields: [],
      reusedFields: [],
      failedFields: [],
      model: null
    };
  }

  const lockRunner = options.lockRunner || withAdvisoryLock;
  const lockedResult = await lockRunner(THORNODE_CORE_LOCK_KEY, async (client) => {
    const previous = await (options.getReadModel || getReadModel)(THORNODE_CORE_MODEL_KEY, {
      client,
      allowStale: true,
      cache: false
    });
    const prevPayload = previousPayload(previous);
    if (!prevPayload) {
      return {
        ok: true,
        skipped: true,
        committed: false,
        reason: 'missing_previous_snapshot',
        revision: null,
        height: 0,
        observedSourceHeight: 0,
        refreshedFields: [],
        reusedFields: [],
        failedFields: targetFields.map((field) => field.key),
        model: null
      };
    }

    const built = await buildTargetedThorNodeCoreSnapshot({
      ...options,
      client,
      previousSnapshot: previous,
      forceFields: targetFields.map((field) => field.key)
    });

    if (built.refreshedFields.length === 0) {
      return {
        ok: false,
        skipped: false,
        committed: false,
        reason: built.thorSourceError ? 'source_unavailable' : 'no_fields_refreshed',
        error: built.thorSourceError ? message(built.thorSourceError) : 'No targeted THORNode fields refreshed',
        revision: null,
        height: built.height,
        observedSourceHeight: built.observedSourceHeight,
        refreshedFields: [],
        reusedFields: built.reusedFields,
        failedFields: built.failedFields,
        staleRejectedFields: built.staleRejectedFields,
        changedMimirKeys: null,
        mimir: null,
        model: null
      };
    }

    const published = await (options.publish || buildAndPublishReadModel)({
      modelKey: THORNODE_CORE_MODEL_KEY,
      schemaVersion: THORNODE_CORE_SCHEMA_VERSION,
      ttlMs: options.ttlMs || THORNODE_CORE_TTL_MS,
      client,
      now: options.now,
      build: async () => ({
        payload: built.payload,
        generatedAt: built.payload.as_of,
        sourceUpdatedAt: built.payload.source_updated_at,
        metadata: {
          partial: built.payload.partial,
          stale: built.payload.stale,
          warnings: built.payload.warnings,
          field_meta: built.payload.field_meta,
          targeted: true,
          refreshed_fields: built.refreshedFields,
          observed_source_height: built.observedSourceHeight
        },
        stats: {
          targeted: true,
          refreshed: built.refreshedFields.length,
          reused: built.reusedFields.length,
          failed: built.failedFields.length,
          observed_source_height: built.observedSourceHeight,
          stale: built.payload.stale
        }
      })
    });

    const revision = buildThorNodeCoreRevision(published?.model || { payload: built.payload, runId: published?.runId }, built.height);
    return {
      ok: true,
      skipped: false,
      committed: true,
      reason: null,
      revision,
      height: built.height,
      observedSourceHeight: built.observedSourceHeight,
      refreshedFields: built.refreshedFields,
      reusedFields: built.reusedFields,
      failedFields: built.failedFields,
      staleRejectedFields: built.staleRejectedFields,
      changedMimirKeys: built.changedMimirKeys,
      mimir: built.mimir,
      runId: published?.runId || null,
      model: published?.model || null
    };
  });

  if (lockedResult?.skipped === true && lockedResult?.reason === 'lock_not_acquired') {
    return {
      ok: true,
      skipped: true,
      committed: false,
      reason: 'lock_not_acquired',
      revision: null,
      height: 0,
      observedSourceHeight: 0,
      refreshedFields: [],
      reusedFields: [],
      failedFields: [],
      model: null
    };
  }

  if (lockedResult?.committed === true) {
    await emitCoreModelReady(options, {
      revision: lockedResult.revision,
      height: lockedResult.height,
      committedAt: lockedResult.model?.publishedAt || lockedResult.model?.generatedAt || new Date().toISOString(),
      refreshedFields: lockedResult.refreshedFields,
      observedSourceHeight: lockedResult.observedSourceHeight
    });
  }

  return lockedResult;
}

export async function getThorNodeCoreSnapshot(options = {}) {
  return getReadModel(THORNODE_CORE_MODEL_KEY, {
    ...options,
    allowStale: options.allowStale !== false
  });
}

export async function runThorNodeCoreSnapshot(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  let publishedMeta = null;
  const result = await lockRunner(THORNODE_CORE_LOCK_KEY, async (client) => {
    const previous = await (options.getReadModel || getReadModel)(THORNODE_CORE_MODEL_KEY, {
      client,
      allowStale: true,
      cache: false
    });
    const published = await (options.publish || buildAndPublishReadModel)({
      modelKey: THORNODE_CORE_MODEL_KEY,
      schemaVersion: THORNODE_CORE_SCHEMA_VERSION,
      ttlMs: options.ttlMs || THORNODE_CORE_TTL_MS,
      client,
      now: options.now,
      build: async () => {
        const payload = await buildThorNodeCoreSnapshot({
          ...options,
          client,
          previousSnapshot: previous
        });
        const refreshedFields = Object.entries(payload.field_meta || {})
          .filter(([, meta]) => meta?.status === 'fresh')
          .map(([key]) => key);
        const height = lastblockValue(payload.lastblock) ? extractThorHeight(payload.lastblock) : 0;
        const observedSourceHeight = Number(payload.field_meta?.lastblock?.observed_source_height) || height;
        publishedMeta = { refreshedFields, height, observedSourceHeight, generatedAt: payload.as_of };
        return {
          payload,
          generatedAt: payload.as_of,
          sourceUpdatedAt: payload.source_updated_at,
          metadata: {
            partial: payload.partial,
            stale: payload.stale,
            warnings: payload.warnings,
            field_meta: payload.field_meta
          },
          stats: {
            refreshed: refreshedFields.length,
            cached: Object.values(payload.field_meta).filter((meta) => meta.status === 'cached').length,
            reused: Object.values(payload.field_meta).filter((meta) => meta.status === 'reused').length,
            errors: payload.warnings.length,
            stale: payload.stale
          }
        };
      }
    });
    return published;
  });

  if (result && !result.skipped && result.model && publishedMeta) {
    const revision = buildThorNodeCoreRevision(result.model, publishedMeta.height);
    if (publishedMeta.refreshedFields.length > 0) {
      await emitCoreModelReady(options, {
        revision,
        height: publishedMeta.height,
        committedAt: result.model.publishedAt || result.model.generatedAt || publishedMeta.generatedAt,
        refreshedFields: publishedMeta.refreshedFields,
        observedSourceHeight: publishedMeta.observedSourceHeight
      });
    }
    return {
      ...result,
      committed: true,
      revision,
      height: publishedMeta.height,
      observedSourceHeight: publishedMeta.observedSourceHeight,
      refreshedFields: publishedMeta.refreshedFields
    };
  }

  return result;
}
