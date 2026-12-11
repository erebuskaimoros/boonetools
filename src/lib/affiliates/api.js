import { booneToolsApi } from '../api/boonetools.js';

async function fetchLocalDevJson(path, { signal = undefined, errorMessage = '' } = {}) {
  const response = await fetch(path, {
    cache: 'no-store',
    signal,
    headers: { Accept: 'application/json' }
  });
  if (!response.ok) {
    throw new Error(errorMessage || `Affiliates dev endpoint failed (${response.status})`);
  }
  return response.json();
}

export async function fetchAffiliatesSummary(options = {}) {
  if (import.meta.env?.DEV) {
    const suffix = options.forceRefresh ? '?refresh=1' : '';
    return fetchLocalDevJson(`/__dev/affiliates${suffix}`, {
      signal: options.signal,
      errorMessage: 'Local Affiliates dev collector failed'
    });
  }
  return booneToolsApi.get('/affiliates', {
    cache: options.forceRefresh ? 'no-cache' : undefined,
    signal: options.signal,
    errorMessage: ({ response }) => `Affiliates snapshot failed (${response.status})`,
    challengeMessage: 'Affiliates backend returned a challenge response'
  });
}

export async function fetchAffiliateSeries(affiliate, { mode = 'brand', range = '90d', forceRefresh = false, signal = undefined } = {}) {
  if (import.meta.env?.DEV) {
    const qs = new URLSearchParams({
      affiliate: String(affiliate || ''),
      mode: String(mode || 'brand'),
      range: String(range || '90d'),
      ...(forceRefresh ? { refresh: '1' } : {})
    });
    return fetchLocalDevJson(`/__dev/affiliates-series?${qs.toString()}`, {
      signal,
      errorMessage: 'Local Affiliate history dev endpoint failed'
    });
  }
  return booneToolsApi.get('/affiliates-series', {
    query: { affiliate, mode, range },
    cache: forceRefresh ? 'no-cache' : undefined,
    signal,
    errorMessage: ({ response }) => `Affiliate history failed (${response.status})`,
    challengeMessage: 'Affiliate history backend returned a challenge response'
  });
}

export async function fetchAffiliateBucketSwaps(affiliate, {
  mode = 'brand',
  period = 'day',
  start = '',
  forceRefresh = false,
  signal = undefined
} = {}) {
  if (import.meta.env?.DEV) {
    const qs = new URLSearchParams({
      affiliate: String(affiliate || ''),
      mode: String(mode || 'brand'),
      period: String(period || 'day'),
      start: String(start || ''),
      ...(forceRefresh ? { refresh: '1' } : {})
    });
    return fetchLocalDevJson(`/__dev/affiliates-swaps?${qs.toString()}`, {
      signal,
      errorMessage: 'Local Affiliate swaps drilldown failed'
    });
  }
  return booneToolsApi.get('/affiliates-swaps', {
    query: { affiliate, mode, period, start },
    cache: forceRefresh ? 'no-cache' : undefined,
    signal,
    errorMessage: ({ response }) => `Affiliate swaps drilldown failed (${response.status})`,
    challengeMessage: 'Affiliate swaps backend returned a challenge response'
  });
}
