import { error, json, parseIntegerParam } from '../lib/http.js';
import { TtlSingleFlightCache } from '../lib/ttl-cache.js';
import { readAffiliateVolume } from '../shared/dynamic-fee-affiliate-ingestion.js';
import { loadDynamicFeeAllowlist } from '../shared/visitor-snapshots.js';

const DAY_SECONDS = 24 * 60 * 60;
const MAX_DAYS = 400;
const MAX_TRANSACTION_DAYS = 31;
const CACHE_TTL_MS = 3_000;
const VALID_IDENTIFIER = /^[a-z0-9._-]{1,128}$/i;
const requestCache = new TtlSingleFlightCache({ ttlMs: CACHE_TTL_MS });

export function buildDynamicFeeAffiliateVolumeParams(url, nowMs = Date.now()) {
  const affiliate = String(url.searchParams.get('affiliate') || '').trim();
  const days = parseIntegerParam(url.searchParams.get('days'), 400, {
    min: 1,
    max: MAX_DAYS
  });
  if (!VALID_IDENTIFIER.test(affiliate)) throw new Error('Invalid affiliate parameter');

  const requestedTo = parseIntegerParam(url.searchParams.get('to'), 0, { min: 0 });
  const includeTransactions = url.searchParams.get('include_transactions') === 'true';
  if (includeTransactions && days > MAX_TRANSACTION_DAYS) {
    throw new Error(`Transaction drilldowns are limited to ${MAX_TRANSACTION_DAYS} days`);
  }
  const currentDayStart = Math.floor(nowMs / 1000 / DAY_SECONDS) * DAY_SECONDS;
  const toTimestamp = requestedTo > 0 ? Math.min(requestedTo, currentDayStart + DAY_SECONDS) : currentDayStart + DAY_SECONDS;
  if (toTimestamp % DAY_SECONDS !== 0) throw new Error('Affiliate history must use UTC day boundaries');
  const fromTimestamp = toTimestamp - days * DAY_SECONDS;

  return { affiliate, days, fromTimestamp, toTimestamp, includeTransactions };
}

function cacheKey(params) {
  return [
    'dynamic-fee-affiliate-volume:v4',
    params.affiliate.toLowerCase(),
    params.fromTimestamp,
    params.toTimestamp,
    params.includeTransactions ? 'transactions' : 'summary'
  ].join(':');
}

async function hasExistingAffiliateRows(client, affiliate) {
  if (!client?.query) return false;
  const { rows = [] } = await client.query(
    `select 1
     from dynamic_fee_affiliate_days
     where affiliate = $1
     union all
     select 1
     from dynamic_fee_affiliate_sync
     where affiliate = $1
     limit 1`,
    [affiliate]
  );
  return rows.length > 0;
}

export async function handleDynamicFeeAffiliateVolume(_request, url, options = {}) {
  let params;
  try {
    params = buildDynamicFeeAffiliateVolumeParams(url, options.nowMs);
  } catch (buildError) {
    return error(buildError.message || 'Invalid affiliate volume parameters', 400);
  }

  const cache = options.requestCache || requestCache;
  const key = cacheKey(params);
  const memoryCached = cache.get(key);
  if (memoryCached) {
    return json(memoryCached.payload, 200, {
      'Cache-Control': memoryCached.payload.partial ? 'public, max-age=5' : 'public, max-age=60',
      'X-Boone-Cache': 'memory'
    });
  }

  const getClient = options.getClient || (await import('../db/pool.js')).getClient;
  const loadAllowlist = options.loadAllowlist || loadDynamicFeeAllowlist;
  const checkExisting = options.hasExistingAffiliateRows || hasExistingAffiliateRows;
  const readVolume = options.readAffiliateVolume || readAffiliateVolume;

  const client = await getClient();
  let allowed = false;
  let allowlist = null;
  try {
    const affiliateLower = params.affiliate.toLowerCase();
    allowlist = await loadAllowlist(client);
    if (allowlist?.affiliates?.has(affiliateLower)) {
      allowed = true;
    } else {
      allowed = await checkExisting(client, affiliateLower);
    }

    if (!allowed) {
      if (!allowlist) {
        return error('Shared dynamic fee data is warming up. Retrying shortly.', 503, {
          'Retry-After': '5',
          'Cache-Control': 'no-store'
        });
      }
      return error('Unknown dynamic fee affiliate', 404, {
        'Cache-Control': 'public, max-age=60'
      });
    }

    const resolved = await cache.getOrLoad(key, async () => ({
      payload: await readVolume(client, params),
      cacheStatus: 'persistent'
    }));

    return json(resolved.payload, 200, {
      'Cache-Control': resolved.payload.partial ? 'public, max-age=5' : 'public, max-age=60',
      'X-Boone-Cache': resolved.cacheStatus
    });
  } finally {
    client.release();
  }
}
