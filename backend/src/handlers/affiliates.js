import { error, json } from '../lib/http.js';
import { createReadModelEtag } from '../shared/read-models.js';
import {
  buildAffiliatesSeries,
  getAffiliatesReadModel
} from '../shared/affiliates.js';
import { buildAffiliateBucketSwaps } from '../shared/affiliates-swaps.js';
import { AFFILIATE_SWAP_PERIODS } from '../../../shared/affiliates/swaps.js';

const VALID_AFFILIATE = /^[a-z0-9._-]{1,128}$/i;
const VALID_RANGES = new Set(['30d', '90d', '1y', 'all']);
const VALID_MODES = new Set(['brand', 'code']);
const VALID_SWAP_PERIODS = new Set(AFFILIATE_SWAP_PERIODS);

function headerValue(request, name) {
  const normalized = String(name || '').toLowerCase();
  return String(request?.headers?.[normalized] ?? request?.headers?.get?.(name) ?? '');
}

function etagMatches(request, etag) {
  return headerValue(request, 'if-none-match')
    .split(',')
    .map((value) => value.trim())
    .includes(etag);
}

export async function handleAffiliates(request, _url, options = {}) {
  const model = await (options.getReadModel || getAffiliatesReadModel)();
  if (!model) {
    return error('Affiliates dashboard is warming', 503, {
      'Cache-Control': 'no-store',
      'Retry-After': '60'
    });
  }

  const payload = model.payload || {};
  const stale = Boolean(model.stale);
  const liveActive = Boolean(payload?.live?.active);
  const modelRevision = payload.model_revision
    || payload.live?.model_revision
    || model.etag
    || model.generatedAt
    || null;
  const etag = createReadModelEtag({ etag: model.etag, stale, modelRevision });
  const headers = {
    'Cache-Control': stale
      ? 'public, max-age=30, stale-if-error=3600'
      : liveActive
        ? 'public, max-age=15, must-revalidate'
        : 'public, max-age=120, stale-while-revalidate=600, stale-if-error=3600',
    ETag: etag,
    'Last-Modified': model.publishedAt || model.generatedAt,
    'X-Boone-Age': String(model.ageSeconds ?? 0),
    'X-Boone-Cache': stale ? 'stale' : 'hit'
  };
  if (etagMatches(request, etag)) return { status: 304, body: null, headers };

  return json({
    ...payload,
    model_revision: modelRevision,
    stale,
    warnings: [...new Set([
      ...(Array.isArray(payload.warnings) ? payload.warnings : []),
      ...(stale ? ['Serving the last successful Affiliates read model'] : [])
    ])],
    read_model: {
      key: model.key,
      schema_version: model.schemaVersion,
      generated_at: model.generatedAt,
      source_updated_at: model.sourceUpdatedAt,
      fresh_until: model.freshUntil,
      published_at: model.publishedAt,
      stale,
      model_revision: modelRevision
    }
  }, 200, headers);
}

export async function handleAffiliatesSeries(_request, url, options = {}) {
  const affiliate = String(url?.searchParams?.get('affiliate') || '').trim().toLowerCase();
  const mode = String(url?.searchParams?.get('mode') || 'brand').trim().toLowerCase();
  const range = String(url?.searchParams?.get('range') || '90d').trim().toLowerCase();

  if (!affiliate || !VALID_AFFILIATE.test(affiliate)) {
    return error('A valid affiliate parameter is required', 400);
  }
  if (!VALID_MODES.has(mode)) {
    return error('mode must be brand or code', 400);
  }
  if (!VALID_RANGES.has(range)) {
    return error('range must be 30d, 90d, 1y, or all', 400);
  }

  const loadSeries = options.buildSeries || (async (params) => {
    const { query } = await import('../db/pool.js');
    return buildAffiliatesSeries({ query }, params);
  });

  const payload = await loadSeries({ affiliate, viewMode: mode, range });
  return json(payload, 200, {
    'Cache-Control': payload?.live?.active
      ? 'public, max-age=15, must-revalidate'
      : 'public, max-age=60, stale-while-revalidate=300'
  });
}

export async function handleAffiliatesSwaps(_request, url, options = {}) {
  const affiliate = String(url?.searchParams?.get('affiliate') || '').trim().toLowerCase();
  const mode = String(url?.searchParams?.get('mode') || 'brand').trim().toLowerCase();
  const period = String(url?.searchParams?.get('period') || 'day').trim().toLowerCase();
  const start = String(url?.searchParams?.get('start') || url?.searchParams?.get('day') || '').trim();

  if (!affiliate || !VALID_AFFILIATE.test(affiliate)) {
    return error('A valid affiliate parameter is required', 400);
  }
  if (!VALID_MODES.has(mode)) {
    return error('mode must be brand or code', 400);
  }
  if (!VALID_SWAP_PERIODS.has(period)) {
    return error('period must be day, week, or month', 400);
  }
  if (!start) {
    return error('start date is required', 400);
  }

  const loadSwaps = options.buildSwaps || (async (params) => {
    const { query } = await import('../db/pool.js');
    return buildAffiliateBucketSwaps({ query }, params);
  });

  try {
    const payload = await loadSwaps({ affiliate, viewMode: mode, period, start });
    return json(payload, 200, {
      'Cache-Control': payload?.partial || payload?.partial_scan
        ? 'public, max-age=15, must-revalidate'
        : 'public, max-age=1800, stale-while-revalidate=3600'
    });
  } catch (failure) {
    const msg = failure?.message || 'Affiliate swaps drilldown failed';
    const isClientError = /must be|valid calendar|valid month|period must|Invalid/i.test(msg);
    return error(msg, isClientError ? 400 : 502);
  }
}
