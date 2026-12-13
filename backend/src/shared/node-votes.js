import { query } from '../db/pool.js';
import { upsertRows } from '../db/sql.js';
import { config } from '../lib/config.js';
import {
  canonicalNodeVoteKey,
  choosePreferredSource,
  EVENT_SOURCE_PRIORITY,
  enrichEventRows,
  recordEventSourceObservations,
  selectPreferredEventRows,
  withEventTransaction
} from '../lib/provenance.js';
import { chunkArray, sleep } from '../lib/utils.js';
import { fetchThorchainRpc } from './rpc.js';
import { fetchThorchain } from './thornode.js';
import { resolveThorchainBlockTime } from './chain-data.js';
import { loadVoteScan, saveVoteScan, voteScanWindow } from './node-vote-acquisition.js';
import { getThorNodeCoreSnapshot } from './thornode-core-snapshot.js';

const THORNODE_TIMEOUT_MS = 8000;
const TX_SEARCH_MAX_PAGE_SIZE = 100;
const SYNC_KEY = 'node-votes-backfill';
const UNKNOWN_NODE_CACHE_HIT_TTL_MS = 5 * 60_000;
const UNKNOWN_NODE_CACHE_MISS_TTL_MS = 60_000;
const UNKNOWN_NODE_CACHE_MAX_ENTRIES = 256;

const NODE_STATUS_CANONICAL = Object.freeze({
  active: 'Active',
  standby: 'Standby',
  disabled: 'Disabled',
  ready: 'Ready',
  whitelisted: 'Whitelisted',
  unknown: 'Unknown'
});

const STATUS_HALT_MIMIR_PATTERN = /^(HALT|PAUSE|SOLVENCYHALT|NODEPAUSE|CHURNINTERVAL|STOPSOLVENCYCHECK)/i;

export const NODE_VERSION_EVENT_QUERY = 'set_version.version EXISTS';
export const NODE_STATUS_CHANGE_EVENT_TYPE = 'UpdateNodeAccountStatus';

export const NODE_VOTE_EVENT_QUERIES = Object.freeze({
  mimir: 'set_node_mimir.key EXISTS',
  upgradePropose: 'propose_upgrade.name EXISTS',
  upgradeApprove: 'approve_upgrade.name EXISTS',
  upgradeReject: 'reject_upgrade.name EXISTS'
});

export function isStatusHaltMimirKey(key) {
  return STATUS_HALT_MIMIR_PATTERN.test(String(key || '').trim());
}

export function normalizeNodeStatus(status) {
  const trimmed = String(status ?? '').trim();
  if (!trimmed) return '';
  return NODE_STATUS_CANONICAL[trimmed.toLowerCase()] || trimmed;
}

export function buildNodeVotesModelRevision(model) {
  if (!model) return null;
  const payload = model.payload || model;
  const generatedAt = model.generatedAt || payload?.as_of || null;
  if (!generatedAt) return null;
  const height = Number(payload?.stats?.latest_height) || 0;
  const suffix = model.runId
    ? `#${model.runId}`
    : (model.etag ? `#${String(model.etag).replace(/^"|"$/g, '').slice(0, 12)}` : '');
  return `${generatedAt}#${height}${suffix}`;
}

const NODE_VOTE_COLUMNS = [
  'event_key',
  'tx_id',
  'height',
  'block_time',
  'event_index',
  'node_address',
  'node_operator_address',
  'node_status',
  'mimir_key',
  'vote_value',
  'vote_value_numeric',
  'source',
  'raw_event',
  'observed_at',
  'updated_at',
  'canonical_key',
  'preferred_source',
  'first_seen_at',
  'last_seen_at',
  'schema_version'
];

function nodeVoteSource(row) {
  return choosePreferredSource('', row?.source || 'unknown');
}

async function upsertCanonicalNodeVotes(client, rows) {
  if (rows.length === 0) return;
  await upsertRows(client, 'node_votes', rows, {
    columns: NODE_VOTE_COLUMNS,
    conflictColumns: ['canonical_key'],
    updateColumns: NODE_VOTE_COLUMNS.filter(
      (column) => column !== 'canonical_key'
    ),
    updateStrategies: {
      first_seen_at: 'least',
      last_seen_at: 'greatest',
      schema_version: 'greatest'
    },
    sourcePreference: {
      column: 'preferred_source',
      priorities: EVENT_SOURCE_PRIORITY,
      observedAtColumn: 'last_seen_at'
    },
    jsonColumns: ['raw_event'],
    chunkSize: 250
  });
}

function normalizePath(path) {
  return path.startsWith('/') ? path : `/${path}`;
}

export async function fetchNodeVotesRpc(path, params = {}, options = {}) {
  return fetchThorchainRpc(path, params, {
    ...options,
    rpcUrls: options.rpcUrls || config.nodeVotesRpcUrls
  });
}

async function fetchThornodeApi(path, options = {}) {
  const url = new URL(normalizePath(path), 'http://thornode.local');
  for (const [key, value] of Object.entries(options.params || {})) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }

  return fetchThorchain(`${url.pathname}${url.search}`, {
    historical: Boolean(options.historical),
    timeoutMs: options.timeoutMs || THORNODE_TIMEOUT_MS
  });
}

export async function fetchCurrentUpgradeProposals(options = {}) {
  const fetcher = options.fetcher || fetchThornodeApi;
  const payload = await fetcher('/thorchain/upgrade_proposals');
  if (payload === null) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.upgrade_proposals)) return payload.upgrade_proposals;
  throw new Error('THORNode returned an invalid upgrade-proposals response');
}

export function tryDecode(value) {
  if (!value) {
    return '';
  }

  try {
    if (/^[A-Za-z0-9+/]+=*$/.test(value) && value.length > 1) {
      const decoded = Buffer.from(value, 'base64').toString('utf8');
      if (/^[\x20-\x7E]*$/.test(decoded) && decoded.length > 0) {
        return decoded;
      }
    }
  } catch {
    // Keep the raw value.
  }

  return String(value);
}

function eventAttributes(event) {
  const attrs = {};
  for (const attribute of event?.attributes || []) {
    const key = tryDecode(attribute.key);
    if (!key) {
      continue;
    }
    attrs[key] = tryDecode(attribute.value);
  }
  return attrs;
}

function numericVoteValue(value) {
  const normalized = String(value ?? '').trim();
  return /^-?\d+(\.\d+)?$/.test(normalized) ? normalized : null;
}

function toIsoOrNull(value) {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function buildEventKey({ txId, height, txIndex, eventIndex, eventType, attrs }) {
  if (txId) {
    return `${txId}:${eventIndex}`;
  }

  return [
    height || 0,
    txIndex ?? 'block',
    eventIndex,
    eventType || '',
    attrs.thor_address || '',
    attrs.name || '',
    attrs.address || '',
    attrs.key || '',
    attrs.value || ''
  ].join(':');
}

export function parseNodeVoteEvents(events, envelope = {}) {
  const rows = [];
  const height = Number(envelope.height || envelope.blockHeight || 0) || 0;
  const txId = String(envelope.txId || envelope.tx_id || '').toUpperCase();
  const txIndex = Number.isFinite(Number(envelope.txIndex)) ? Number(envelope.txIndex) : null;
  const blockTime = toIsoOrNull(envelope.blockTime) || null;

  (events || []).forEach((event, index) => {
    const eventType = String(event?.type || '');
    const isMimirVote = eventType === 'set_node_mimir';
    const isUpgradeVote = eventType === 'approve_upgrade' || eventType === 'reject_upgrade';
    if (!isMimirVote && !isUpgradeVote) {
      return;
    }

    const attrs = eventAttributes(event);
    const upgradeName = isUpgradeVote ? String(attrs.name || '').trim() : '';
    const mimirKey = isUpgradeVote
      ? `UPGRADE-${upgradeName}`.toUpperCase()
      : String(attrs.key || '').trim().toUpperCase();
    const nodeAddress = String(
      isUpgradeVote ? (attrs.thor_address || attrs.address || attrs.signer) : (attrs.address || attrs.signer)
    ).trim();
    const voteValue = isUpgradeVote
      ? (eventType === 'approve_upgrade' ? 'approve' : 'reject')
      : String(attrs.value ?? '').trim();

    if (!mimirKey || !nodeAddress) {
      return;
    }

    rows.push({
      event_key: buildEventKey({
        txId,
        height,
        txIndex,
        eventIndex: index,
        eventType,
        attrs
      }),
      tx_id: txId,
      height,
      block_time: blockTime,
      event_index: index,
      node_address: nodeAddress,
      node_operator_address: '',
      node_status: '',
      mimir_key: mimirKey,
      vote_value: voteValue,
      vote_value_numeric: numericVoteValue(voteValue),
      source: envelope.source || 'backfill',
      raw_event: {
        type: eventType,
        attributes: attrs,
        tx_index: txIndex
      },
      observed_at: envelope.observedAt || new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
  });

  return rows;
}

export function parseUpgradeProposalEvents(events, envelope = {}) {
  const rows = [];
  const height = Number(envelope.height || envelope.blockHeight || 0) || 0;
  const txId = String(envelope.txId || envelope.tx_id || '').trim().toUpperCase();
  const blockTime = toIsoOrNull(envelope.blockTime) || null;
  const origin = envelope.origin || (txId ? 'tx' : 'finalize_block');

  (events || []).forEach((event, index) => {
    if (String(event?.type || '') !== 'propose_upgrade') return;
    const attrs = eventAttributes(event);
    const upgradeName = String(attrs.name || '').trim();
    const nodeAddress = String(attrs.thor_address || attrs.address || attrs.signer || '').trim();
    if (!upgradeName) return;
    const mimirKey = `UPGRADE-${upgradeName}`.toUpperCase();
    const targetHeight = Math.max(0, Math.trunc(Number(attrs.height) || 0));
    rows.push({
      event_type: 'propose_upgrade',
      canonical_key: [
        'propose-upgrade',
        String(height),
        upgradeName.toUpperCase(),
        nodeAddress.toLowerCase()
      ].join(':'),
      height,
      target_height: targetHeight,
      upgrade_name: upgradeName,
      mimir_key: mimirKey,
      node_address: nodeAddress,
      info: String(attrs.info || ''),
      tx_id: txId,
      event_index: index,
      block_time: blockTime,
      origin,
      source: envelope.source || 'ws'
    });
  });

  return rows;
}

export function parseNodeVersionEvents(events, envelope = {}) {
  const rows = [];
  const height = Number(envelope.height || envelope.blockHeight || 0) || 0;
  const txId = String(envelope.txId || envelope.tx_id || '').trim().toUpperCase();
  const blockTime = toIsoOrNull(envelope.blockTime) || null;
  const origin = envelope.origin || (txId ? 'tx' : 'finalize_block');

  (events || []).forEach((event, index) => {
    if (String(event?.type || '') !== 'set_version') return;
    const attrs = eventAttributes(event);
    const nodeAddress = String(
      attrs.thor_address || attrs.address || attrs.node_address || attrs.signer || ''
    ).trim();
    const version = String(attrs.version || '').trim();
    if (!nodeAddress || !version) return;
    rows.push({
      event_type: 'set_version',
      canonical_key: [
        'set-version',
        String(height),
        nodeAddress.toLowerCase(),
        version
      ].join(':'),
      height,
      tx_id: txId,
      event_index: index,
      node_address: nodeAddress,
      version,
      block_time: blockTime,
      origin,
      source: envelope.source || 'ws'
    });
  });

  return rows;
}

export function parseNodeStatusChangeEvents(events, envelope = {}) {
  const rows = [];
  const height = Number(envelope.height || envelope.blockHeight || 0) || 0;
  const txId = String(envelope.txId || envelope.tx_id || '').trim().toUpperCase();
  const blockTime = toIsoOrNull(envelope.blockTime) || null;
  const origin = envelope.origin || (txId ? 'tx' : 'finalize_block');

  (events || []).forEach((event, index) => {
    if (String(event?.type || '') !== NODE_STATUS_CHANGE_EVENT_TYPE) return;
    const attrs = eventAttributes(event);
    // Exact ThorNode manager_validator_current.go attribute keys: Address, Former:, Current:
    const nodeAddress = String(
      attrs.Address ?? attrs.address ?? attrs.node_address ?? ''
    ).trim();
    const formerStatus = normalizeNodeStatus(
      attrs['Former:'] ?? attrs.Former ?? attrs.former ?? ''
    );
    const currentStatus = normalizeNodeStatus(
      attrs['Current:'] ?? attrs.Current ?? attrs.current ?? ''
    );
    if (!nodeAddress || (!formerStatus && !currentStatus)) return;
    rows.push({
      event_type: NODE_STATUS_CHANGE_EVENT_TYPE,
      canonical_key: [
        'node-status',
        String(height),
        nodeAddress.toLowerCase(),
        formerStatus,
        currentStatus
      ].join(':'),
      height,
      tx_id: txId,
      event_index: index,
      node_address: nodeAddress,
      former_status: formerStatus,
      current_status: currentStatus,
      block_time: blockTime,
      origin,
      source: envelope.source || 'ws'
    });
  });

  return rows;
}

export function parseNodeVoteTxSearchTx(tx, blockTime = null) {
  return parseNodeVoteEvents(tx?.tx_result?.events || [], {
    txId: tx?.hash || '',
    height: Number(tx?.height || 0),
    txIndex: Number(tx?.index || 0),
    blockTime,
    source: 'backfill'
  });
}

export function parseNodeVersionTxSearchTx(tx, blockTime = null) {
  return parseNodeVersionEvents(tx?.tx_result?.events || [], {
    txId: tx?.hash || '',
    height: Number(tx?.height || 0),
    blockTime,
    origin: 'tx',
    source: 'backfill'
  });
}

export async function upsertNodeVersionUpdates(client, rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return 0;
  }

  const deduped = new Map();
  const nowIso = new Date().toISOString();
  for (const row of rows) {
    const height = Math.trunc(Number(row?.height) || 0);
    const nodeAddress = String(row?.node_address || '').trim();
    const version = String(row?.version || '').trim();
    if (height <= 0 || !nodeAddress || !version) continue;
    const canonicalKey = String(row?.canonical_key || '').trim()
      || ['set-version', String(height), nodeAddress.toLowerCase(), version].join(':');
    const normalized = {
      canonical_key: canonicalKey,
      tx_id: String(row?.tx_id || '').trim().toUpperCase(),
      height,
      block_time: toIsoOrNull(row?.block_time),
      event_index: Math.max(0, Math.trunc(Number(row?.event_index) || 0)),
      node_address: nodeAddress,
      node_operator_address: String(row?.node_operator_address || '').trim(),
      node_status: normalizeNodeStatus(row?.node_status || ''),
      version,
      origin: String(row?.origin || 'tx').trim() || 'tx',
      source: String(row?.source || 'rpc').trim() || 'rpc',
      observed_at: toIsoOrNull(row?.observed_at) || nowIso,
      updated_at: nowIso
    };
    const prev = deduped.get(canonicalKey);
    if (!prev) {
      deduped.set(canonicalKey, normalized);
    } else {
      deduped.set(canonicalKey, {
        ...prev,
        tx_id: prev.tx_id || normalized.tx_id,
        block_time: prev.block_time || normalized.block_time,
        node_operator_address: prev.node_operator_address || normalized.node_operator_address,
        node_status: prev.node_status || normalized.node_status,
        origin: prev.origin === 'tx' ? prev.origin : normalized.origin
      });
    }
  }

  const records = [...deduped.values()];
  if (records.length === 0) return 0;

  for (const chunk of chunkArray(records, 250)) {
    const values = [];
    const tuples = chunk.map((record) => {
      const start = values.length + 1;
      values.push(
        record.canonical_key,
        record.tx_id,
        record.height,
        record.block_time,
        record.event_index,
        record.node_address,
        record.node_operator_address,
        record.node_status,
        record.version,
        record.origin,
        record.source,
        record.observed_at,
        record.updated_at
      );
      return `($${start}, $${start + 1}, $${start + 2}, $${start + 3}, $${start + 4}, $${start + 5}, $${start + 6}, $${start + 7}, $${start + 8}, $${start + 9}, $${start + 10}, $${start + 11}, $${start + 12})`;
    });
    await client.query(
      `insert into node_version_updates (
         canonical_key, tx_id, height, block_time, event_index,
         node_address, node_operator_address, node_status, version,
         origin, source, observed_at, updated_at
       ) values ${tuples.join(', ')}
       on conflict (canonical_key) do update set
         tx_id = case when node_version_updates.tx_id <> '' then node_version_updates.tx_id else excluded.tx_id end,
         block_time = coalesce(node_version_updates.block_time, excluded.block_time),
         node_operator_address = case when excluded.node_operator_address <> '' then excluded.node_operator_address else node_version_updates.node_operator_address end,
         node_status = case when excluded.node_status <> '' then excluded.node_status else node_version_updates.node_status end,
         origin = case when node_version_updates.origin = 'tx' then node_version_updates.origin else excluded.origin end,
         source = excluded.source,
         observed_at = least(node_version_updates.observed_at, excluded.observed_at),
         updated_at = excluded.updated_at`,
      values
    );
  }

  return records.length;
}

export function parseNodeVoteCosmosTxResponse(txResponse) {
  return parseNodeVoteEvents(txResponse?.events || [], {
    txId: txResponse?.txhash || '',
    height: Number(txResponse?.height || 0),
    txIndex: Number(txResponse?.tx_index || 0),
    blockTime: txResponse?.timestamp || null,
    source: 'rpc'
  });
}

export async function upsertNodeVotes(client, rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return 0;
  }

  const enriched = await enrichEventRows(client, {
    table: 'node_votes',
    rows,
    canonicalKey: canonicalNodeVoteKey,
    source: nodeVoteSource,
    observedAt: (row) => row.observed_at
  });
  const canonicalRows = selectPreferredEventRows(enriched);

  await withEventTransaction(client, async () => {
    await upsertCanonicalNodeVotes(client, canonicalRows);
    await recordEventSourceObservations(client, {
      domain: 'node-votes',
      rows: enriched,
      source: nodeVoteSource,
      sourceEventKey: (row) => row.event_key,
      rawReference: (row) => ({
        event_key: row.event_key,
        tx_id: row.tx_id,
        height: row.height
      })
    });
  });

  return enriched.length;
}

function normalizeNodeMetadata(node) {
  const nodeAddress = String(node?.node_address || '').trim();
  if (!nodeAddress) {
    return null;
  }

  return {
    node_address: nodeAddress,
    node_operator_address: String(node.node_operator_address || '').trim(),
    node_status: normalizeNodeStatus(node.status || node.node_status || '')
  };
}

const unknownNodeMetadataInflight = new Map();
const unknownNodeMetadataCache = new Map();

export function clearNodeMetadataLookupCacheForTest() {
  unknownNodeMetadataInflight.clear();
  unknownNodeMetadataCache.clear();
}

function pruneUnknownNodeMetadataCache(nowMs) {
  for (const [key, entry] of unknownNodeMetadataCache.entries()) {
    if (entry.expiresAt <= nowMs) unknownNodeMetadataCache.delete(key);
  }
  while (unknownNodeMetadataCache.size > UNKNOWN_NODE_CACHE_MAX_ENTRIES) {
    const oldestKey = unknownNodeMetadataCache.keys().next().value;
    if (oldestKey === undefined) break;
    unknownNodeMetadataCache.delete(oldestKey);
  }
}

function buildNodeMetadataMap(nodes) {
  const map = new Map();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const metadata = normalizeNodeMetadata(node);
    if (metadata) {
      map.set(metadata.node_address, metadata);
    }
  }
  return map;
}

async function loadCachedCoreNodeMap(options = {}) {
  try {
    const reader = options.getCoreSnapshot || getThorNodeCoreSnapshot;
    const snapshot = await reader({
      client: options.client,
      allowStale: true
    });
    const nodes = snapshot?.payload?.nodes ?? snapshot?.nodes;
    if (!Array.isArray(nodes) || nodes.length === 0) return null;
    return buildNodeMetadataMap(nodes);
  } catch {
    return null;
  }
}

async function fetchCurrentNodeMap(options = {}) {
  const fetcher = options.fetchThornode || fetchThornodeApi;
  const nodes = await fetcher('/thorchain/nodes', {
    timeoutMs: options.lookupTimeoutMs || THORNODE_TIMEOUT_MS
  });
  return buildNodeMetadataMap(nodes);
}

async function fetchHistoricalNodeMetadata(nodeAddress, height, options = {}) {
  const fetcher = options.fetchThornode || fetchThornodeApi;
  const node = await fetcher(`/thorchain/node/${nodeAddress}`, {
    historical: true,
    timeoutMs: options.lookupTimeoutMs || THORNODE_TIMEOUT_MS,
    params: height > 0 ? { height } : {}
  });
  return normalizeNodeMetadata(node);
}

async function lookupUnknownNodeMetadataCoalesced(nodeAddress, height, options = {}) {
  const normalizedHeight = Math.max(0, Math.trunc(Number(height) || 0));
  const cacheKey = `${nodeAddress}:${normalizedHeight}`;
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const nowMs = nowFn();

  const cached = unknownNodeMetadataCache.get(cacheKey);
  if (cached && cached.expiresAt > nowMs) {
    return cached.value;
  }

  const existingInflight = unknownNodeMetadataInflight.get(cacheKey);
  if (existingInflight) {
    return existingInflight;
  }

  const promise = (async () => {
    try {
      const metadata = await fetchHistoricalNodeMetadata(nodeAddress, normalizedHeight, options);
      const settledMs = nowFn();
      pruneUnknownNodeMetadataCache(settledMs);
      unknownNodeMetadataCache.set(cacheKey, {
        value: metadata || null,
        expiresAt: settledMs + (metadata ? UNKNOWN_NODE_CACHE_HIT_TTL_MS : UNKNOWN_NODE_CACHE_MISS_TTL_MS)
      });
      return metadata || null;
    } catch {
      const settledMs = nowFn();
      pruneUnknownNodeMetadataCache(settledMs);
      unknownNodeMetadataCache.set(cacheKey, {
        value: null,
        expiresAt: settledMs + UNKNOWN_NODE_CACHE_MISS_TTL_MS
      });
      return null;
    } finally {
      if (unknownNodeMetadataInflight.get(cacheKey) === promise) {
        unknownNodeMetadataInflight.delete(cacheKey);
      }
    }
  })();

  unknownNodeMetadataInflight.set(cacheKey, promise);
  return promise;
}

async function runConcurrent(items, concurrency, worker) {
  const queue = [...items];
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      await worker(item);
    }
  });
  await Promise.all(workers);
}

export async function enrichRowsWithNodeMetadata(rows, options = {}) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return [];
  }

  try {
    // H2: Read cached nodes from DB thornode-core:v1 first (<1ms, 0 HTTP calls),
    // falling back to live /thorchain/nodes only when the DB cache is absent/empty.
    let nodeMap = await loadCachedCoreNodeMap(options);
    if (!nodeMap || nodeMap.size === 0) {
      nodeMap = options.allowLiveNodesFallback === false
        ? new Map()
        : await fetchCurrentNodeMap(options).catch(() => new Map());
    }

    const missingByNode = new Map();
    for (const row of rows) {
      if (!row?.node_address) continue;
      if (!nodeMap.has(row.node_address) && !missingByNode.has(row.node_address)) {
        missingByNode.set(row.node_address, row);
      }
    }

    const maxUnknownLookups = options.maxUnknownLookups === undefined
      ? missingByNode.size
      : Math.max(0, Math.trunc(Number(options.maxUnknownLookups) || 0));
    const missingList = [...missingByNode.values()].slice(0, maxUnknownLookups);

    if (missingList.length > 0) {
      await runConcurrent(
        missingList,
        Math.max(1, Number(options.concurrency) || config.nodeVotesNodeMetadataConcurrency),
        async (row) => {
          const metadata = await lookupUnknownNodeMetadataCoalesced(
            row.node_address,
            row.height,
            options
          );
          if (metadata) {
            nodeMap.set(row.node_address, metadata);
          }
          const delayMs = options.requestDelayMs ?? config.nodeVotesRequestDelayMs;
          if (delayMs > 0) {
            await sleep(delayMs);
          }
        }
      );
    }

    return rows.map((row) => {
      const metadata = nodeMap.get(row.node_address);
      return {
        ...row,
        node_operator_address: metadata?.node_operator_address || row.node_operator_address || '',
        node_status: normalizeNodeStatus(metadata?.node_status || row.node_status || '')
      };
    });
  } catch {
    // Metadata enrichment must never block or drop vote persistence (H2).
    return rows.map((row) => ({
      ...row,
      node_operator_address: row.node_operator_address || '',
      node_status: normalizeNodeStatus(row.node_status || '')
    }));
  }
}

function sixMonthsAgo(reference) {
  const start = new Date(reference.getTime());
  start.setUTCMonth(start.getUTCMonth() - Math.max(1, config.nodeVotesBackfillMonths));
  return start;
}

function daysAgo(reference, days) {
  const start = new Date(reference.getTime());
  start.setUTCDate(start.getUTCDate() - Math.max(1, Math.trunc(Number(days) || 1)));
  return start;
}

export function resolveNodeVoteBackfillWindow({ endTime, startTime, latestStoredTime } = {}) {
  const resolvedEndTime = toIsoOrNull(endTime) || new Date().toISOString();
  const explicitStartTime = toIsoOrNull(startTime);
  if (explicitStartTime) {
    return {
      mode: 'explicit',
      startTime: explicitStartTime,
      endTime: resolvedEndTime,
      latestStoredTime: toIsoOrNull(latestStoredTime) || '',
      lookbackDays: 0
    };
  }

  const fullStartTime = sixMonthsAgo(new Date(resolvedEndTime)).toISOString();
  const storedTime = toIsoOrNull(latestStoredTime);
  if (!storedTime) {
    return {
      mode: 'full',
      startTime: fullStartTime,
      endTime: resolvedEndTime,
      latestStoredTime: '',
      lookbackDays: 0
    };
  }

  const lookbackDays = Math.max(1, Math.trunc(Number(config.nodeVotesBackfillLookbackDays) || 14));
  const rollingStartTime = daysAgo(new Date(storedTime), lookbackDays).toISOString();
  return {
    mode: 'rolling',
    startTime: new Date(Math.max(Date.parse(fullStartTime), Date.parse(rollingStartTime))).toISOString(),
    endTime: resolvedEndTime,
    latestStoredTime: storedTime,
    lookbackDays
  };
}

export function buildProtocolMimirBackfillOptions({
  startTime,
  endTime,
  startHeight,
  endHeight
} = {}) {
  const options = { startTime, endTime };
  const confirmedStartHeight = Math.trunc(Number(startHeight || 0));
  const confirmedEndHeight = Math.trunc(Number(endHeight || 0));
  if (confirmedStartHeight > 0 && confirmedEndHeight >= confirmedStartHeight) {
    options.startHeight = confirmedStartHeight;
    options.endHeight = confirmedEndHeight;
  }
  return options;
}

function statusHeights(status) {
  const syncInfo = status?.result?.sync_info || {};
  return {
    earliestHeight: Number(syncInfo.earliest_block_height || 0),
    latestHeight: Number(syncInfo.latest_block_height || 0),
    earliestTime: toIsoOrNull(syncInfo.earliest_block_time),
    latestTime: toIsoOrNull(syncInfo.latest_block_time)
  };
}

export async function fetchNodeVotesRpcStatus(options = {}) {
  return fetchNodeVotesRpc('/status', {}, options);
}

export async function fetchNodeVotesBlockTime(height, options = {}) {
  if (options.client) return resolveThorchainBlockTime(options.client, height, {
    rpcOptions: { ...options, cooldownClient: options.client, rpcUrls: options.rpcUrls || config.nodeVotesRpcUrls }
  });
  const payload = await fetchNodeVotesRpc('/block', {
    height: Math.trunc(Number(height))
  }, options);

  return toIsoOrNull(payload?.result?.block?.header?.time);
}

export async function findNodeVotesStartHeight(startTime, status = null, options = {}) {
  const transportOptions = { sharedCooldown: false, ...(options.transportOptions || {}) };
  const fetchBlockTime = options.fetchBlockTime
    || ((height) => fetchNodeVotesBlockTime(height, transportOptions));
  const rpcStatus = status || await fetchNodeVotesRpcStatus(transportOptions);
  const bounds = statusHeights(rpcStatus);
  const targetMs = Date.parse(startTime);

  if (!Number.isFinite(targetMs)) {
    throw new Error(`Invalid node vote start time: ${startTime}`);
  }

  if (bounds.earliestHeight <= 0 || bounds.latestHeight <= 0) {
    throw new Error('Unable to read RPC block height bounds');
  }

  if (bounds.earliestTime && Date.parse(bounds.earliestTime) >= targetMs) {
    return bounds.earliestHeight;
  }

  if (bounds.latestTime && Date.parse(bounds.latestTime) <= targetMs) {
    return bounds.latestHeight;
  }

  let low = bounds.earliestHeight;
  let high = bounds.latestHeight;

  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    let midTime = null;
    let sampledHeight = mid;
    let initialError = null;
    try {
      midTime = await fetchBlockTime(mid);
    } catch (error) {
      initialError = error;
      // Liquify archive routing can occasionally reject one otherwise valid
      // block with "Too many hops". An adjacent block is close enough for the
      // time-to-height binary search and avoids failing the entire backfill.
      for (const nearbyHeight of [mid - 1, mid + 1]) {
        if (nearbyHeight < low || nearbyHeight > high) continue;
        try {
          midTime = await fetchBlockTime(nearbyHeight);
          sampledHeight = nearbyHeight;
          break;
        } catch {
          // Try the other adjacent height before preserving the first error.
        }
      }
    }
    if (!midTime && initialError) throw initialError;
    const sampledMs = Date.parse(midTime || '');
    const midMs = sampledMs + ((mid - sampledHeight) * 6_000);

    if (!Number.isFinite(midMs)) {
      throw new Error(`Unable to read block time for height ${mid}`);
    }

    if (midMs < targetMs) {
      low = mid + 1;
    } else {
      high = mid;
    }

    if (config.nodeVotesRequestDelayMs > 0) {
      await sleep(config.nodeVotesRequestDelayMs);
    }
  }

  return low;
}

async function fetchNodeVoteTxPage({
  startHeight,
  endHeight,
  page,
  perPage,
  eventQuery,
  transportOptions
}) {
  const queryText = `tx.height>=${startHeight} AND tx.height<=${endHeight} AND ${eventQuery}`;
  const payload = await fetchNodeVotesRpc('/tx_search', {
    query: `"${queryText}"`,
    page,
    per_page: perPage,
    order_by: '"asc"'
  }, transportOptions);

  if (payload?.error) {
    throw new Error(payload.error?.data || payload.error?.message || 'tx_search failed');
  }
  if (!payload?.result || !/^\d+$/.test(String(payload.result.total_count))
    || (payload.result.txs != null && !Array.isArray(payload.result.txs))) {
    throw new Error('Incomplete transaction search response');
  }

  return {
    total: Number(payload?.result?.total_count || 0),
    txs: Array.isArray(payload?.result?.txs) ? payload.result.txs : []
  };
}

export async function fetchNodeVoteTxs({ startHeight, endHeight }, options = {}) {
  const perPage = Math.min(
    TX_SEARCH_MAX_PAGE_SIZE,
    Math.max(1, Number(config.nodeVotesTxSearchPageSize || TX_SEARCH_MAX_PAGE_SIZE))
  );
  const eventQueries = options.eventQueries || [NODE_VOTE_EVENT_QUERIES.mimir];
  const byHash = new Map();
  let total = 0;

  for (const eventQuery of eventQueries) {
    let queryRows = 0;
    let expectedTotal = null;
    const seen = new Set();
    for (let page = 1; ; page += 1) {
      const result = await (options.fetchPage || fetchNodeVoteTxPage)({
        startHeight,
        endHeight,
        page,
        perPage,
        eventQuery,
        transportOptions: options.transportOptions
      });
      if (!Number.isSafeInteger(result.total) || result.total < 0 || !Array.isArray(result.txs)
        || (expectedTotal !== null && result.total !== expectedTotal)) {
        throw new Error('Incomplete transaction search: invalid or changing total');
      }
      expectedTotal = result.total;

      total += page === 1 ? result.total : 0;
      queryRows += result.txs.length;
      for (const tx of result.txs) {
        const identity = String(tx?.hash || `${tx?.height || 0}:${tx?.index || 0}`).toUpperCase();
        if (seen.has(identity)) throw new Error('Incomplete transaction search: duplicate page result');
        seen.add(identity);
        byHash.set(identity, tx);
      }

      if (result.txs.length === 0 && queryRows < result.total) throw new Error('Truncated transaction search');
      if (queryRows > result.total) throw new Error('Incomplete transaction search: inconsistent row count');
      if (queryRows === result.total) {
        break;
      }

      if (config.nodeVotesRequestDelayMs > 0) {
        await sleep(config.nodeVotesRequestDelayMs);
      }
    }
  }

  return {
    total,
    txs: [...byHash.values()]
  };
}

export async function fetchNodeVoteCosmosTxs({ startHeight, endHeight }, options = {}) {
  const limit = Math.min(
    TX_SEARCH_MAX_PAGE_SIZE,
    Math.max(1, Number(options.limit || config.nodeVotesTxSearchPageSize || TX_SEARCH_MAX_PAGE_SIZE))
  );
  const fetchPage = options.fetchPage || (async (page) => fetchThornodeApi(
    '/cosmos/tx/v1beta1/txs',
    {
      timeoutMs: 30_000,
      params: {
        query: `tx.height>=${startHeight} AND tx.height<=${endHeight} AND set_node_mimir.key EXISTS`,
        page,
        limit,
        order_by: 'ORDER_BY_ASC'
      }
    }
  ));
  const responses = [];
  let total = 0;
  let expectedTotal = null;
  const seen = new Set();

  for (let page = 1; ; page += 1) {
    const payload = await fetchPage(page);
    if (!/^\d+$/.test(String(payload?.total))
      || (payload?.tx_responses != null && !Array.isArray(payload.tx_responses))) {
      throw new Error('Incomplete Cosmos transaction search response');
    }
    const pageResponses = Array.isArray(payload?.tx_responses) ? payload.tx_responses : [];
    total = Math.max(0, Number(payload?.total || 0));
    if (!Number.isSafeInteger(total) || (expectedTotal !== null && total !== expectedTotal)) {
      throw new Error('Incomplete Cosmos transaction search: changing total');
    }
    expectedTotal = total;
    for (const tx of pageResponses) {
      const identity = String(tx?.txhash || '').toUpperCase();
      if (!identity || seen.has(identity)) throw new Error('Incomplete Cosmos transaction search: missing or duplicate identity');
      seen.add(identity);
    }
    responses.push(...pageResponses);

    if (pageResponses.length === 0 && responses.length < total) throw new Error('Truncated Cosmos transaction search');
    if (responses.length > total) throw new Error('Incomplete Cosmos transaction search: inconsistent row count');
    if (responses.length === total) break;

    if (config.nodeVotesRequestDelayMs > 0) {
      await sleep(config.nodeVotesRequestDelayMs);
    }
  }

  return {
    total: total || responses.length,
    txs: responses,
    rows: responses.flatMap(parseNodeVoteCosmosTxResponse)
  };
}

export async function resolveNodeVoteHeightRange(startTime, endTime, options = {}) {
  const startMs = Date.parse(startTime || '');
  const endMs = Date.parse(endTime || '');
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) throw new Error('Invalid vote scan time bounds');
  const bases = [...new Set(options.rpcUrls || config.nodeVotesRpcUrls)];
  let lastError;
  const retained = [];
  const finish = async (base, status, bounds, partial) => {
    const transportOptions = { sharedCooldown: false, client: options.client, cooldownClient: options.client, rpcUrls: [base] };
    const startHeight = partial ? bounds.earliestHeight : Math.trunc(Number(options.startHeight || 0))
      || await findNodeVotesStartHeight(startTime, status, { transportOptions });
    let endHeight = bounds.latestHeight;
    let scannedEndTime = bounds.latestTime;
    if (Date.parse(bounds.latestTime) > endMs) {
      endHeight = await findNodeVotesStartHeight(endTime, status, { transportOptions });
      scannedEndTime = await fetchNodeVotesBlockTime(endHeight, transportOptions);
    }
    if (startHeight > endHeight || !scannedEndTime) throw new Error('Vote cursor is ahead of the provider head');
    const coverageStartTime = partial ? bounds.earliestTime : new Date(startMs).toISOString();
    return { startHeight, endHeight, endTime: scannedEndTime, rpcUrls: [base],
      coverageStartHeight: startHeight, coverageStartTime, requestedStartTime: new Date(startMs).toISOString(),
      historyComplete: !partial };
  };
  // The indexed transaction provider must advertise these retained blocks. A
  // newer local listener head cannot establish an archive provider's coverage.
  for (const base of bases) {
    const transportOptions = { sharedCooldown: false, client: options.client, cooldownClient: options.client, rpcUrls: [base] };
    try {
      const status = await (options.fetchStatus || fetchNodeVotesRpcStatus)(transportOptions);
      const bounds = statusHeights(status);
      const sync = status?.result?.sync_info;
      if (!Number.isSafeInteger(bounds.earliestHeight) || bounds.earliestHeight <= 0
        || !Number.isSafeInteger(bounds.latestHeight) || bounds.latestHeight < bounds.earliestHeight
        || !bounds.earliestTime || !bounds.latestTime || sync?.catching_up !== false
        || status?.result?.node_info?.other?.tx_index === 'off') {
        throw new Error('RPC provider cannot establish indexed vote coverage');
      }
      const nowMs = Number(options.nowMs ?? Date.now());
      if (Date.parse(bounds.latestTime) > nowMs) throw new Error('RPC provider returned a future head');
      const requestedHeight = Math.trunc(Number(options.startHeight || 0));
      if (requestedHeight > 0 ? requestedHeight < bounds.earliestHeight : startMs < Date.parse(bounds.earliestTime)) {
        if (Date.parse(bounds.earliestTime) <= endMs) retained.push({ base, status, bounds });
        throw new Error('RPC provider has pruned blocks needed for vote coverage');
      }
      return await finish(base, status, bounds, false);
    } catch (error) { lastError = error; }
  }
  if (options.allowPartialHistory !== false) {
    for (const candidate of retained.sort((a, b) => a.bounds.earliestHeight - b.bounds.earliestHeight || b.bounds.latestHeight - a.bounds.latestHeight)) {
      try { return await finish(candidate.base, candidate.status, candidate.bounds, true); }
      catch (error) { lastError = error; }
    }
  }
  throw lastError || new Error('No RPC provider available for vote coverage');
}

async function fetchNodeVoteRowsFromCosmos(startTime, endTime, options = {}) {
  const range = await (options.resolveRange || resolveNodeVoteHeightRange)(startTime, endTime, options);
  const { startHeight, endHeight } = range;
  const result = await fetchNodeVoteCosmosTxs({ startHeight, endHeight });
  return { ...result, ...range };
}

async function fetchNodeVoteRowsFromRpc(startTime, endTime, options = {}) {
  const range = await (options.resolveRange || resolveNodeVoteHeightRange)(startTime, endTime, options);
  const { startHeight, endHeight } = range;

  const txResult = await fetchNodeVoteTxs({ startHeight, endHeight }, { transportOptions: { cooldownClient: options.client, rpcUrls: range.rpcUrls } });
  const heights = [...new Set(
    txResult.txs
      .map((tx) => Number(tx?.height || 0))
      .filter((height) => height > 0)
  )];
  const blockTimes = await fetchBlockTimesForHeights(heights, options);
  const rows = txResult.txs.flatMap((tx) => (
    parseNodeVoteTxSearchTx(tx, blockTimes.get(Number(tx?.height || 0)) || null)
  ));

  return {
    ...range,
    total: txResult.total,
    txs: txResult.txs,
    rows
  };
}

async function fetchNodeUpgradeRowsFromRpc(startTime, endTime, options = {}) {
  const range = await (options.resolveRange || resolveNodeVoteHeightRange)(startTime, endTime, options);
  const { startHeight, endHeight } = range;
  const txResult = await fetchNodeVoteTxs(
    { startHeight, endHeight },
    {
      transportOptions: { cooldownClient: options.client, rpcUrls: range.rpcUrls },
      // CometBFT's event query grammar does not provide a portable OR form.
      // Search proposal, approval, and rejection attributes independently,
      // then de-dupe transaction hashes before parsing complete event sets.
      eventQueries: [
        NODE_VOTE_EVENT_QUERIES.upgradePropose,
        NODE_VOTE_EVENT_QUERIES.upgradeApprove,
        NODE_VOTE_EVENT_QUERIES.upgradeReject
      ]
    }
  );
  const heights = [...new Set(
    txResult.txs
      .map((tx) => Number(tx?.height || 0))
      .filter((height) => height > 0)
  )];
  const blockTimes = await fetchBlockTimesForHeights(heights, options);
  const rows = txResult.txs.flatMap((tx) => (
    parseNodeVoteTxSearchTx(tx, blockTimes.get(Number(tx?.height || 0)) || null)
  )).filter((row) => row.mimir_key.startsWith('UPGRADE-'));

  return { ...range, total: txResult.total, txs: txResult.txs, rows };
}

async function fetchNodeVersionRowsFromRpc(startTime, endTime, options = {}) {
  const range = await (options.resolveRange || resolveNodeVoteHeightRange)(startTime, endTime, options);
  const { startHeight, endHeight } = range;
  const txResult = await fetchNodeVoteTxs(
    { startHeight, endHeight },
    {
      transportOptions: { cooldownClient: options.client, rpcUrls: range.rpcUrls },
      eventQueries: [NODE_VERSION_EVENT_QUERY]
    }
  );
  const heights = [...new Set(
    txResult.txs
      .map((tx) => Number(tx?.height || 0))
      .filter((height) => height > 0)
  )];
  const blockTimes = await fetchBlockTimesForHeights(heights, options);
  const rows = txResult.txs.flatMap((tx) => (
    parseNodeVersionTxSearchTx(tx, blockTimes.get(Number(tx?.height || 0)) || null)
  ));

  return { ...range, total: txResult.total, txs: txResult.txs, rows };
}

async function fetchBlockTimesForHeights(heights, options = {}) {
  const times = new Map();

  await runConcurrent(
    heights,
    Math.max(1, config.nodeVotesBlockTimeConcurrency),
    async (height) => {
      {
        const blockTime = await fetchNodeVotesBlockTime(height, { client: options.client, cooldownClient: options.client });
        if (blockTime) {
          times.set(height, blockTime);
        }
      }

      if (config.nodeVotesRequestDelayMs > 0) {
        await sleep(config.nodeVotesRequestDelayMs);
      }
    }
  );

  return times;
}

async function saveNodeVoteSyncState(client, payload) {
  await upsertRows(client, 'node_vote_sync_state', [
    {
      sync_key: SYNC_KEY,
      start_height: payload.startHeight,
      last_scanned_height: payload.endHeight,
      end_height: payload.endHeight,
      start_time: payload.startTime,
      end_time: payload.endTime,
      complete: Boolean(payload.complete),
      updated_at: new Date().toISOString(),
      stats_json: payload.stats || {}
    }
  ], {
    conflictColumns: ['sync_key'],
    jsonColumns: ['stats_json']
  });
}

async function loadNodeVoteSyncState(client) {
  const { rows } = await client.query(
    `select sync_key, start_height, last_scanned_height, end_height, start_time, end_time, complete, stats_json
     from node_vote_sync_state
     where sync_key = $1
     limit 1`,
    [SYNC_KEY]
  );
  return rows[0] || null;
}

export async function runNodeVoteBackfill(client, options = {}) {
  const previousSyncState = await loadNodeVoteSyncState(client);
  const latestTime = toIsoOrNull(options.endTime) || new Date().toISOString();
  const fullStartTime = sixMonthsAgo(new Date(latestTime)).toISOString();
  let savedPrimary = await loadVoteScan(client, 'mimir');
  let savedUpgrade = await loadVoteScan(client, 'upgrades');
  let savedVersion = await loadVoteScan(client, 'versions');
  const window = voteScanWindow({ previous: savedPrimary,
    endTime: latestTime, startTime: options.startTime, fullStartTime });
  const upgradeWindow = voteScanWindow({ previous: savedUpgrade,
    endTime: latestTime, startTime: options.startTime, fullStartTime });
  const versionWindow = voteScanWindow({ previous: savedVersion,
    endTime: latestTime, startTime: options.startTime, fullStartTime });
  const ranges = new Map();
  const statuses = new Map();
  const fetchStatus = (transport) => {
    const key = JSON.stringify(transport.rpcUrls);
    if (!statuses.has(key)) statuses.set(key, (options.fetchStatus || fetchNodeVotesRpcStatus)(transport));
    return statuses.get(key);
  };
  const resolveRange = (start, end, scanOptions = {}) => {
    const key = `${start}:${end}:${scanOptions.startHeight || 0}`;
    if (!ranges.has(key)) ranges.set(key, resolveNodeVoteHeightRange(start, end, { ...scanOptions, fetchStatus }));
    return ranges.get(key);
  };
  const startTime = window.startTime;
  const scanOptions = { client, startHeight: window.startHeight, resolveRange };
  let primaryRange = null;
  let upgradeRange = null;

  let rows = [];
  let startHeight = 0;
  let endHeight = 0;
  let source = 'rpc';
  let cosmosRestError = '';
  let txSearchTotal = 0;
  let txCount = 0;
  let upgradeTxSearchTotal = 0;
  let upgradeTxCount = 0;
  let upgradeError = '';

  let primaryError = '';
  try {
    const result = await (options.fetchRpcRows || fetchNodeVoteRowsFromRpc)(startTime, latestTime, scanOptions);
    primaryRange = { startTime, ...result };
    rows = result.rows;
    startHeight = result.startHeight;
    endHeight = result.endHeight;
    txSearchTotal = result.total;
    txCount = result.txs.length;
  } catch (error) {
    primaryError = error?.message || String(error);
    try {
      const result = await (options.fetchCosmosRows || fetchNodeVoteRowsFromCosmos)(startTime, latestTime, scanOptions);
      rows = result.rows;
      txSearchTotal = result.total;
      txCount = result.txs.length;
      source = 'cosmos-rest';
    } catch (error) { cosmosRestError = error?.message || String(error); }
  }

  // Upgrade stance changes are searched separately from set_node_mimir votes.
  // Separate proposal/approval/rejection searches avoid relying on a
  // non-portable OR expression in CometBFT's query grammar.
  let upgradeRows = [];
  try {
    const upgradeResult = await (options.fetchUpgradeRows || fetchNodeUpgradeRowsFromRpc)(upgradeWindow.startTime, latestTime,
      { client, startHeight: upgradeWindow.startHeight, resolveRange });
    upgradeRange = { startTime: upgradeWindow.startTime, endTime: latestTime, ...upgradeResult };
    upgradeRows = upgradeResult.rows;
    upgradeTxSearchTotal = upgradeResult.total;
    upgradeTxCount = upgradeResult.txs.length;
    startHeight = startHeight || upgradeResult.startHeight;
    endHeight = Math.max(endHeight, upgradeResult.endHeight);
  } catch (error) {
    // Current upgrade state is independently overlaid from THORNode's
    // authoritative proposal response. A temporary archive-index failure must
    // not discard an otherwise healthy RPC/Cosmos Mimir ingestion pass.
    upgradeError = error?.message || String(error);
  }
  const mergedRows = new Map();
  for (const row of [...rows, ...upgradeRows]) {
    const identity = row.tx_id
      ? `${String(row.tx_id).toUpperCase()}:${row.event_index}`
      : row.event_key;
    mergedRows.set(identity, row);
  }
  rows = [...mergedRows.values()];

  rows = options.enrichRows
    ? await options.enrichRows(rows)
    : await enrichRowsWithNodeMetadata(rows, { client });

  const inserted = await (options.upsertVotes || upsertNodeVotes)(client, rows);
  if (primaryRange) savedPrimary = await saveVoteScan(client, 'mimir', { ...primaryRange, source: 'rpc' });
  if (upgradeRange) savedUpgrade = await saveVoteScan(client, 'upgrades', { ...upgradeRange, source: 'rpc' });

  let versionRange = null;
  let versionTxSearchTotal = 0;
  let versionTxCount = 0;
  let versionEventCount = 0;
  let versionUpserted = 0;
  let versionError = '';
  try {
    const versionResult = await (options.fetchVersionRows || fetchNodeVersionRowsFromRpc)(
      versionWindow.startTime,
      latestTime,
      { client, startHeight: versionWindow.startHeight, resolveRange }
    );
    const enrichedVersionRows = options.enrichRows
      ? await options.enrichRows(versionResult.rows)
      : await enrichRowsWithNodeMetadata(versionResult.rows, { client });
    versionUpserted = await (options.upsertVersionUpdates || upsertNodeVersionUpdates)(client, enrichedVersionRows);
    versionRange = { startTime: versionWindow.startTime, endTime: latestTime, ...versionResult };
    versionTxSearchTotal = versionResult.total;
    versionTxCount = versionResult.txs.length;
    versionEventCount = enrichedVersionRows.length;
    savedVersion = await saveVoteScan(client, 'versions', { ...versionRange, source: 'rpc' });
    startHeight = startHeight || versionResult.startHeight;
    endHeight = Math.max(endHeight, versionResult.endHeight);
  } catch (error) {
    // Version update history is additive for operator responsiveness scoring.
    // Preserve Mimir and upgrade ingestion if the version scan fails.
    versionError = error?.message || String(error);
  }

  let protocolMimir = null;
  let protocolMimirError = '';
  try {
    const { runProtocolMimirBackfill } = await import('./protocol-mimir-changes.js');
    protocolMimir = await (options.runProtocolBackfill || runProtocolMimirBackfill)(client, {
      startTime: options.startTime, endTime: latestTime, resolveHeightRange: resolveRange
    });
  } catch (error) {
    // Protocol changes are additive history. Preserve the existing validator
    // vote backfill and last-good summary when archive RPC is temporarily down.
    protocolMimirError = error?.message || String(error);
  }

  const stats = {
    mode: window.mode,
    source,
    cosmos_rest_error: cosmosRestError,
    mimir_error: primaryError,
    mimir_history_status: primaryError ? 'degraded' : savedPrimary?.historyComplete === false ? 'partial' : 'complete',
    mimir_coverage_verified: Boolean(primaryRange),
    mimir_coverage: savedPrimary,
    lookback_days: window.mode === 'incremental' ? 1 / 24 : 0,
    start_height: startHeight,
    end_height: endHeight,
    start_time: startTime,
    end_time: latestTime,
    tx_search_total: txSearchTotal,
    tx_count: txCount,
    upgrade_tx_search_total: upgradeTxSearchTotal,
    upgrade_tx_count: upgradeTxCount,
    upgrade_error: upgradeError,
    upgrade_history_status: upgradeError ? 'degraded' : savedUpgrade?.historyComplete === false ? 'partial' : 'complete',
    upgrade_coverage: savedUpgrade,
    upgrade_event_count: rows.filter((row) => row.mimir_key.startsWith('UPGRADE-')).length,
    version_tx_search_total: versionTxSearchTotal,
    version_tx_count: versionTxCount,
    version_event_count: versionEventCount,
    version_upserted: versionUpserted,
    version_error: versionError,
    version_history_status: versionError ? 'degraded' : savedVersion?.historyComplete === false ? 'partial' : 'complete',
    version_coverage: savedVersion,
    protocol_mimir: protocolMimir,
    protocol_mimir_error: protocolMimirError,
    protocol_mimir_history_status: protocolMimirError ? 'degraded' : protocolMimir?.history_complete === false ? 'partial' : 'complete',
    event_count: rows.length,
    upserted: inserted,
    unique_vote_keys: new Set(rows.map((row) => row.mimir_key)).size,
    unique_nodes: new Set(rows.map((row) => row.node_address)).size,
    unique_operators: new Set(rows.map((row) => row.node_operator_address || row.node_address)).size
  };
  const displayStartTime = options.startTime || fullStartTime;
  const syncStartHeight = options.startTime ? startHeight : Number(previousSyncState?.start_height || startHeight);

  await saveNodeVoteSyncState(client, {
    startHeight: syncStartHeight,
    endHeight,
    startTime: displayStartTime,
    endTime: latestTime,
    complete: !primaryError && !upgradeError && !protocolMimirError
      && savedPrimary?.historyComplete !== false && savedUpgrade?.historyComplete !== false && protocolMimir?.history_complete !== false,
    stats
  });

  return stats;
}

export async function writeNodeVoteListenerHeartbeat(payload) {
  await query('delete from node_vote_job_runs where job_name = $1', ['node-votes-ws-listener']);
  await query(
    `insert into node_vote_job_runs
      (job_name, started_at, finished_at, status, stats_json)
     values ($1, $2, $3, $4, $5)`,
    [
      'node-votes-ws-listener',
      payload.started_at,
      payload.finished_at,
      payload.status,
      payload.stats_json || {}
    ]
  );
}

export { SYNC_KEY as NODE_VOTES_SYNC_KEY };
