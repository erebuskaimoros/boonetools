import { booneToolsApi } from './boonetools.js';

const CACHE_TTL_MS = 10_000;
const cache = new Map();
const inflight = new Map();
const fieldGenerations = new Map();
const keyGenerations = new Map();
let globalGeneration = 0;

const FIELD_BY_PATH = Object.freeze({
  '/thorchain/inbound_addresses': 'inbound_addresses',
  '/thorchain/nodes': 'nodes',
  '/thorchain/mimir': 'mimir',
  '/thorchain/lastblock': 'lastblock',
  '/thorchain/network': 'network',
  '/thorchain/pools': 'pools',
  '/thorchain/constants': 'constants',
  '/thorchain/version': 'version',
  '/thorchain/mimir/nodes_all': 'node_mimirs'
});

function normalizedPath(path) {
  return String(path || '').split('?')[0];
}

function normalizeQuery(query) {
  if (!query || typeof query !== 'object') return {};
  const entries = [];
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') {
      entries.push([key, String(value)]);
    }
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

function buildCacheKey(field, query) {
  return JSON.stringify([field, normalizeQuery(query)]);
}

function getFieldGeneration(field) {
  return fieldGenerations.get(field) || 0;
}

function getKeyGeneration(key) {
  return keyGenerations.get(key) || 0;
}

function normalizeRevision(revision) {
  if (revision === undefined || revision === null) return null;
  const trimmed = String(revision).trim();
  return trimmed || null;
}

function pathDescriptor(path) {
  const normalized = normalizedPath(path);
  if (FIELD_BY_PATH[normalized]) return { field: FIELD_BY_PATH[normalized] };
  if (normalized.startsWith('/thorchain/mimir/key/')) {
    return {
      field: 'mimir',
      mimirKey: decodeURIComponent(normalized.slice('/thorchain/mimir/key/'.length)).toUpperCase()
    };
  }
  const poolMatch = normalized.match(/^\/thorchain\/pool\/([^/]+)$/);
  if (poolMatch) {
    return { field: 'pools', pool: decodeURIComponent(poolMatch[1]).toUpperCase() };
  }
  return null;
}

/**
 * Invalidate cached core snapshot entries and bump monotonic generations so
 * older in-flight fetches can never overwrite newer completions or slots.
 *
 * Accepts a single field name, an array/iterable of field names, or empty/null
 * to invalidate all fields.
 *
 * @param {string | Iterable<string> | null} [fields]
 */
export function invalidateCoreSnapshotFields(fields) {
  if (fields === undefined || fields === null || fields === '') {
    globalGeneration += 1;
    cache.clear();
    inflight.clear();
    return;
  }

  const list = typeof fields === 'string'
    ? [fields]
    : (Array.isArray(fields) ? fields : Array.from(fields || []));
  const normalized = list.map((item) => String(item || '').trim()).filter(Boolean);

  if (normalized.length === 0) {
    globalGeneration += 1;
    cache.clear();
    inflight.clear();
    return;
  }

  const targets = new Set(normalized);
  for (const field of targets) {
    fieldGenerations.set(field, getFieldGeneration(field) + 1);
  }
  for (const [key, entry] of cache.entries()) {
    if (targets.has(entry.field)) cache.delete(key);
  }
  for (const [key, entry] of inflight.entries()) {
    if (targets.has(entry.field)) inflight.delete(key);
  }
}

/**
 * One snapshot field, optionally narrowed (for example `{ fields: 'status,total_bond' }` on nodes).
 *
 * @param {string} field
 * @param {Record<string, any>} [query]
 * @param {{ forceRefresh?: boolean, revision?: string | number | null, now?: () => number }} [options]
 */
export async function loadCoreSnapshotField(field, query = {}, options = {}) {
  const normalizedField = String(field || '').trim();
  const safeQuery = query && typeof query === 'object' ? query : {};
  /** @type {{ forceRefresh?: boolean, revision?: string | number | null, now?: () => number }} */
  const safeOptions = options && typeof options === 'object' ? options : {};
  const forceRefresh = Boolean(safeOptions.forceRefresh);
  const revision = normalizeRevision(safeOptions.revision);
  const now = typeof safeOptions.now === 'function' ? safeOptions.now : () => Date.now();
  const key = buildCacheKey(normalizedField, safeQuery);

  if (!forceRefresh) {
    const cached = cache.get(key);
    const revisionMatches = !revision || cached?.revision === revision;
    if (cached && revisionMatches && now() - cached.fetchedAt < CACHE_TTL_MS) {
      return cached.value;
    }
    const existingInflight = inflight.get(key);
    if (existingInflight && (!revision || existingInflight.revision === revision)) {
      return existingInflight.promise;
    }
  }

  const nextKeyGen = getKeyGeneration(key) + 1;
  keyGenerations.set(key, nextKeyGen);
  if (forceRefresh || revision) {
    cache.delete(key);
    inflight.delete(key);
  }

  const capturedGlobalGen = globalGeneration;
  const capturedFieldGen = getFieldGeneration(normalizedField);
  const capturedKeyGen = nextKeyGen;
  const isCurrent = () => (
    capturedGlobalGen === globalGeneration
    && capturedFieldGen === getFieldGeneration(normalizedField)
    && capturedKeyGen === getKeyGeneration(key)
  );

  const requestQuery = {
    ...safeQuery,
    field: normalizedField,
    ...(revision ? { rev: revision } : {})
  };
  const requestOptions = {
    query: requestQuery,
    headers: { Accept: 'application/vnd.boonetools.v2+json' },
    normalizeEnvelope: false,
    errorMessage: `BooneTools core snapshot field ${normalizedField} is unavailable`,
    ...(forceRefresh || revision ? { cache: 'no-cache' } : {})
  };

  let pending;
  pending = booneToolsApi.get('/network-snapshot', requestOptions).then((envelope) => {
    const value = envelope?.data;
    if (isCurrent()) {
      cache.set(key, {
        field: normalizedField,
        value,
        fetchedAt: now(),
        revision
      });
    }
    return value;
  }).finally(() => {
    const currentSlot = inflight.get(key);
    if (currentSlot && currentSlot.promise === pending && isCurrent()) {
      inflight.delete(key);
    }
  });

  inflight.set(key, {
    field: normalizedField,
    promise: pending,
    generation: capturedKeyGen,
    revision
  });
  return pending;
}

/**
 * @param {string} path
 * @param {{ blockHeight?: number | string | null, forceRefresh?: boolean, revision?: string | number | null }} [options]
 */
export async function resolveCoreSnapshotPath(path, options = {}) {
  if (options.blockHeight || String(path || '').includes('?height=')) {
    return { handled: false, value: null };
  }
  const descriptor = pathDescriptor(path);
  if (!descriptor) return { handled: false, value: null };
  const fieldValue = await loadCoreSnapshotField(descriptor.field, {}, {
    forceRefresh: Boolean(options.forceRefresh),
    revision: options.revision
  });
  if (descriptor.mimirKey) {
    const entry = Object.entries(fieldValue || {}).find(
      ([key]) => String(key).toUpperCase() === descriptor.mimirKey
    );
    if (!entry) throw new Error(`Mimir key ${descriptor.mimirKey} is not in the core snapshot`);
    return { handled: true, value: String(entry[1]) };
  }
  if (descriptor.pool) {
    const pool = (Array.isArray(fieldValue) ? fieldValue : []).find(
      (row) => String(row?.asset || '').toUpperCase() === descriptor.pool
    );
    if (!pool) throw new Error(`Pool ${descriptor.pool} is not in the core snapshot`);
    return { handled: true, value: pool };
  }
  return { handled: true, value: fieldValue };
}

export function clearCoreSnapshotCache() {
  invalidateCoreSnapshotFields();
}
