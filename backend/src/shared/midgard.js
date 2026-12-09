import { config } from '../lib/config.js';
import { ProviderRequestError, requestFromProviders } from '../lib/provider-client.js';
import { acquireCached, acquisitionSourceKey, loadAcquisition, saveAcquisition } from './acquisition-cache.js';
import { providerLifecycleHooks } from './provider-cooldown.js';
import { isMidgardPayloadInvalid as shouldRetryMidgardResponse } from '../../../shared/midgard-policy.js';
import { isProviderRateLimitError } from '../../../shared/provider-policy.js';

const MIDGARD_PRIMARY = (config.midgardUrls[0] || config.midgardUrl).replace(/\/$/, '');
const MIDGARD_FALLBACK = (config.midgardUrls[1] || config.midgardFallbackUrl).replace(/\/$/, '');
const MIDGARD_REQUEST_TIMEOUT_MS = 10000;
const MIDGARD_HEALTH_NAMESPACE = 'midgard-health:v1';
const MIDGARD_HEALTH_BUCKET_MS = 300_000;
const MIDGARD_HEALTH_RETRY_MS = 30_000;

const MIDGARD_BASES = Array.from(
  new Set(config.midgardUrls.map((base) => base.replace(/\/$/, '')).filter(Boolean))
);

function createMidgardError(message, details = {}) {
  return new ProviderRequestError(message, details);
}

export const isMidgardRateLimitError = isProviderRateLimitError;

function cooldownScope(path) {
  const route = String(path).split(/[?#]/, 1)[0];
  if (/^\/actions\/?$/.test(route)) return 'actions';
  const endpoint = route.match(/^\/(health|churns|network|bonds)(?:\/|$)/)?.[1];
  if (endpoint) return `midgard-${endpoint}`;
  const affiliateSub = route.match(/^\/history\/affiliate\/(stats|earnings)(?:\/|$)/)?.[1];
  if (affiliateSub) return `midgard-history-affiliate-${affiliateSub}`;
  const history = route.match(/^\/history\/(swaps|depths|earnings|rune|affiliate)(?:\/|$)/)?.[1];
  return history ? `midgard-history-${history}` : undefined;
}

export async function fetchMidgard(path, options = {}) {
  const {
    bases = MIDGARD_BASES,
    validateResponse = shouldRetryMidgardResponse
  } = options;
  const baseList = Array.isArray(bases) && bases.length ? bases : MIDGARD_BASES;
  return requestFromProviders({
    bases: baseList,
    path,
    timeoutMs: options.timeoutMs || MIDGARD_REQUEST_TIMEOUT_MS,
    ...(options.midgardBudget !== undefined ? { midgardBudget: options.midgardBudget } : {}),
    ...(options.midgardBudgetClass ? { midgardBudgetClass: options.midgardBudgetClass } : {}),
    ...(options.signal || options.request ? { request: { ...options.request,
      ...(options.signal ? { signal: options.signal } : {}) } } : {}),
    headers: {
      Accept: 'application/json',
      'x-client-id': config.providerClientId
    },
    ...providerLifecycleHooks({
      client: options.cooldownClient,
      enabled: options.sharedCooldown,
      // Ordinary endpoint failures stay local to their bounded family, shared
      // across assets and query variants. Gateway limits still block every family.
      scope: cooldownScope(path)
    }),
    validateResponse: (payload) => (
      typeof validateResponse === 'function' && validateResponse(path, payload)
        ? createMidgardError(`Midgard returned an unusable response for ${path}`)
        : null
    ),
    shouldStop: (error) => !error?.skipProvider && isMidgardRateLimitError(error),
    errorMessage: ({ status, statusText }) => (
      `Midgard error: ${status} ${statusText} for ${path}`
    )
  });
}

export async function fetchMidgardBond(bondAddress, options = {}) {
  const payload = await fetchMidgard(`/bonds/${bondAddress}`, {
    ...options,
    validateResponse: (_path, data) => !Array.isArray(data?.nodes)
  });

  return payload;
}

export async function fetchMidgardActions(params = {}, options = {}) {
  const query = new URLSearchParams(params).toString();
  const path = query ? `/actions?${query}` : '/actions';

  return fetchMidgard(path, {
    ...options,
    validateResponse: (candidatePath, data) => (
      shouldRetryMidgardResponse(candidatePath, data) || !Array.isArray(data?.actions)
    )
  });
}

export async function fetchMidgardChurns(options = {}) {
  const payload = await fetchMidgard('/churns', {
    ...options,
    validateResponse: (_path, data) => !Array.isArray(data)
  });

  return payload;
}

export async function fetchMidgardNetwork(options = {}) {
  return fetchMidgard('/network', {
    ...options,
    validateResponse: (_path, data) => !data || typeof data !== 'object' || Array.isArray(data)
  });
}

function isValidHealthObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function midgardHealthExpiryMs(payload, observedAtMs) {
  const timestamp = Number(payload?.lastAggregated?.timestamp) * 1000;
  const height = Number(payload?.lastAggregated?.height);
  const nextBucket = (Math.floor(timestamp / MIDGARD_HEALTH_BUCKET_MS) + 1) * MIDGARD_HEALTH_BUCKET_MS;
  return payload?.database === true && payload?.inSync === true
    && Number.isSafeInteger(height) && height > 0
    && Number.isFinite(timestamp) && timestamp > 0
    && timestamp <= observedAtMs && nextBucket > observedAtMs
    ? Math.min(observedAtMs + MIDGARD_HEALTH_BUCKET_MS, nextBucket)
    : observedAtMs + MIDGARD_HEALTH_RETRY_MS;
}

/**
 * Shared cross-process Midgard /health watermark backed by source_observations.
 * Keyed strictly by provider base so single-provider watermark provenance is
 * never mixed, aligned to 5-minute UTC boundaries, and always billed as `live`.
 */
export async function fetchMidgardHealth(client, options = {}) {
  const baseList = Array.isArray(options.bases) && options.bases.length ? options.bases : MIDGARD_BASES;
  const base = String(options.base || baseList[0] || MIDGARD_PRIMARY).replace(/\/+$/, '');
  const nowFn = () => {
    const resolved = typeof options.now === 'function' ? options.now() : options.now;
    if (resolved instanceof Date) return resolved.getTime();
    if (typeof resolved === 'number' && Number.isFinite(resolved)) return resolved;
    const parsed = Date.parse(String(resolved || ''));
    return Number.isFinite(parsed) ? parsed : Date.now();
  };
  const fetcher = options.fetchMidgard || fetchMidgard;
  const directFetch = (db) => fetcher('/health', {
    ...options,
    bases: [base],
    cooldownClient: options.cooldownClient ?? db ?? client,
    midgardBudgetClass: 'live',
    validateResponse: options.validateResponse || ((_path, payload) => !isValidHealthObject(payload))
  });
  if (!client || typeof client.query !== 'function' || options.useCache === false) {
    return directFetch(client);
  }
  const identity = { provider: acquisitionSourceKey(base) };
  const minWatermarkMs = Number(options.minWatermarkMs) || 0;
  const nowMs = nowFn();
  const load = options.loadCached || loadAcquisition;
  const save = options.saveCached || saveAcquisition;
  let force = Boolean(options.force);
  try {
    const existing = await load(client, MIDGARD_HEALTH_NAMESPACE, identity, { nowMs });
    if (existing && isValidHealthObject(existing.payload) && !force) {
      const watermarkMs = Number(existing.payload?.lastAggregated?.timestamp) * 1000;
      const observedMs = Date.parse(existing.observedAt || '');
      const meetsWatermark = !minWatermarkMs || (Number.isFinite(watermarkMs) && watermarkMs >= minWatermarkMs);
      const withinRetryFloor = Number.isFinite(observedMs) && nowMs - observedMs < MIDGARD_HEALTH_RETRY_MS;
      if (meetsWatermark || withinRetryFloor) return existing.payload;
      force = true;
    }
  } catch {
    return directFetch(client);
  }
  const nextUtcBoundary = (Math.floor(nowMs / MIDGARD_HEALTH_BUCKET_MS) + 1) * MIDGARD_HEALTH_BUCKET_MS;
  const ttlMs = Math.max(1_000, Math.min(MIDGARD_HEALTH_BUCKET_MS, nextUtcBoundary - nowMs));
  let loadedPayload = null;
  let loadedAtMs = 0;
  const acquire = options.acquire || acquireCached;
  try {
    const record = await acquire(client, {
      namespace: MIDGARD_HEALTH_NAMESPACE,
      identity,
      ttlMs,
      force,
      nowMs: nowFn,
      source: 'midgard:health',
      validate: isValidHealthObject,
      load: async (db) => {
        const payload = await directFetch(db);
        loadedPayload = payload;
        loadedAtMs = nowFn();
        return payload;
      }
    });
    if (loadedPayload) {
      const exactExpiryMs = midgardHealthExpiryMs(loadedPayload, loadedAtMs || nowFn());
      const savedExpiryMs = Date.parse(record?.expiresAt || '');
      if (!Number.isFinite(savedExpiryMs) || exactExpiryMs < savedExpiryMs - 1_000) {
        await save(client, {
          namespace: MIDGARD_HEALTH_NAMESPACE,
          identity,
          payload: loadedPayload,
          source: 'midgard:health',
          observedAt: new Date(loadedAtMs || nowFn()).toISOString(),
          expiresAt: new Date(exactExpiryMs).toISOString()
        }).catch(() => {});
      }
    }
    return record.payload;
  } catch (error) {
    if (loadedPayload) return loadedPayload;
    throw error;
  }
}

export async function fetchMidgardSwapHistory(params = {}) {
  const query = new URLSearchParams(params).toString();
  const path = query ? `/history/swaps?${query}` : '/history/swaps';

  return fetchMidgard(path, {
    validateResponse: (candidatePath, data) => (
      shouldRetryMidgardResponse(candidatePath, data) || !Array.isArray(data?.intervals)
    )
  });
}

export {
  MIDGARD_BASES,
  MIDGARD_FALLBACK,
  MIDGARD_PRIMARY
};
