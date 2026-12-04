import { error, json, parseIntegerParam } from '../lib/http.js';
import { TtlSingleFlightCache } from '../lib/ttl-cache.js';
import { getDynamicFeeEpochTransactions } from '../shared/dynamic-fee-transactions.js';
import { getCachedResponse, setCachedResponse } from '../shared/response-cache.js';
import { loadDynamicFeeAllowlist } from '../shared/visitor-snapshots.js';

const SEALED_CACHE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const LIVE_CACHE_TTL_MS = 180 * 1000;
export const LIVE_HEIGHT_SNAP_BLOCKS = 50;
const VALID_IDENTIFIER = /^[a-z0-9._-]{1,128}$/i;
const VALID_ASSET = /^[a-z0-9._~:-]{1,192}$/i;
const VALID_PAIR = /^[a-z0-9._~:-]{1,192}\|[a-z0-9._~:-]{1,192}$/i;
const requestCache = new TtlSingleFlightCache({ ttlMs: LIVE_CACHE_TTL_MS });

function buildParams(url) {
  const affiliate = String(url.searchParams.get('affiliate') || '').trim();
  const asset = String(url.searchParams.get('asset') || '').trim();
  const pair = String(url.searchParams.get('pair') || '').trim();
  const startHeight = parseIntegerParam(url.searchParams.get('start_height'), 0, { min: 1 });
  const endHeight = parseIntegerParam(url.searchParams.get('end_height'), 0, { min: 1 });
  const epochBlocks = parseIntegerParam(url.searchParams.get('epoch_blocks'), 0, {
    min: 1,
    max: 100_000
  });
  const live = url.searchParams.get('live') === 'true';

  if (!VALID_IDENTIFIER.test(affiliate)) throw new Error('Invalid affiliate parameter');
  if (!VALID_ASSET.test(asset)) throw new Error('Invalid asset parameter');
  if (!VALID_PAIR.test(pair)) throw new Error('Invalid pair parameter');
  if (!startHeight || !endHeight || startHeight > endHeight) {
    throw new Error('Invalid epoch block range');
  }
  if (!epochBlocks || endHeight - startHeight + 1 > epochBlocks) {
    throw new Error('Epoch block range exceeds epoch_blocks');
  }

  return {
    affiliate,
    asset,
    pair,
    epochBlocks,
    range: { startHeight, endHeight, live }
  };
}

export function alignDynamicFeeEpochParams(params, allowlist) {
  const epochBlocks = allowlist?.epochBlocks || params.epochBlocks;
  if (params.epochBlocks !== epochBlocks) {
    throw new Error('epoch_blocks does not match active dynamic fee configuration');
  }
  if ((params.range.startHeight - 1) % epochBlocks !== 0) {
    throw new Error('start_height must align to an epoch boundary');
  }

  const sealedEndHeight = params.range.startHeight + epochBlocks - 1;
  if (!params.range.live) {
    if (params.range.endHeight !== sealedEndHeight) {
      throw new Error('end_height must align to the sealed epoch boundary');
    }
    return params;
  }

  const headHeight = Number(allowlist?.blockHeight) || 0;
  if (headHeight > 0 && params.range.startHeight > headHeight) {
    throw new Error('Live epoch start_height is ahead of current chain height');
  }

  const liveCeiling = headHeight > 0
    ? Math.min(sealedEndHeight, headHeight)
    : Math.min(sealedEndHeight, params.range.endHeight);
  const snappedEndHeight = Math.max(
    params.range.startHeight,
    Math.min(sealedEndHeight, Math.floor(liveCeiling / LIVE_HEIGHT_SNAP_BLOCKS) * LIVE_HEIGHT_SNAP_BLOCKS)
  );

  return {
    ...params,
    epochBlocks,
    range: {
      ...params.range,
      endHeight: snappedEndHeight
    }
  };
}

function cacheKey(params) {
  return [
    'dynamic-fee-transactions:v1',
    params.affiliate.toLowerCase(),
    params.asset.toUpperCase(),
    params.pair.toUpperCase(),
    params.range.startHeight,
    params.range.endHeight,
    params.range.live ? 'live' : 'sealed'
  ].join(':');
}

export async function handleDynamicFeeTransactions(_request, url, options = {}) {
  let params;
  try {
    params = buildParams(url);
  } catch (buildError) {
    return error(buildError.message || 'Invalid dynamic fee transaction parameters', 400);
  }

  let dbQuery = options.query;
  let allowlist;
  if (options.loadAllowlist) {
    allowlist = await options.loadAllowlist();
  } else {
    const pool = await import('../db/pool.js');
    dbQuery = dbQuery || pool.query;
    allowlist = await loadDynamicFeeAllowlist({ query: dbQuery });
  }

  if (!allowlist) {
    return error('Shared dynamic fee data is warming up. Retrying shortly.', 503, {
      'Retry-After': '5',
      'Cache-Control': 'no-store'
    });
  }

  const affiliateLower = params.affiliate.toLowerCase();
  const pairUpper = params.pair.toUpperCase();
  const allowedPairs = allowlist.pairsByAffiliate?.get(affiliateLower);
  if (!allowlist.affiliates?.has(affiliateLower) || !allowedPairs?.has(pairUpper)) {
    return error('Unknown dynamic fee affiliate or pair', 404, {
      'Cache-Control': 'public, max-age=60'
    });
  }

  try {
    params = alignDynamicFeeEpochParams(params, allowlist);
  } catch (alignmentError) {
    return error(alignmentError.message || 'Invalid dynamic fee epoch range', 400);
  }

  const cache = options.requestCache || requestCache;
  const loadCached = options.getCachedResponse || getCachedResponse;
  const storeCached = options.setCachedResponse || setCachedResponse;
  const loadTransactions = options.getTransactions || getDynamicFeeEpochTransactions;
  const cooldownClient = options.cooldownClient || (dbQuery ? { query: dbQuery } : undefined);

  const key = cacheKey(params);
  const memoryCached = cache.get(key);
  const resolved = memoryCached || await cache.getOrLoad(key, async () => {
    const cached = await loadCached(key);
    if (cached) return { payload: cached.payload, cacheStatus: 'persistent' };

    const result = await loadTransactions({ ...params, cooldownClient });
    const payload = {
      ...result,
      truncated: Boolean(result.truncated),
      pair: params.pair,
      start_height: params.range.startHeight,
      end_height: params.range.endHeight,
      live: params.range.live,
      fee_volume_basis: 'selected-pair-executed-leg-rune',
      display_volume_basis: 'route-input-usd',
      source: 'midgard-actions+thornode-swap-events'
    };
    await storeCached(
      key,
      payload,
      params.range.live ? LIVE_CACHE_TTL_MS : SEALED_CACHE_TTL_MS
    );
    return { payload, cacheStatus: 'miss' };
  });

  return json(resolved.payload, 200, {
    'Cache-Control': params.range.live ? 'public, max-age=60' : 'public, max-age=86400',
    'X-Boone-Cache': memoryCached ? 'memory' : resolved.cacheStatus
  });
}
