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
  try {
    return await booneToolsApi.get('/affiliates', {
      cache: options.forceRefresh ? 'no-cache' : undefined,
      signal: options.signal,
      errorMessage: ({ response }) => `Affiliates snapshot failed (${response.status})`,
      challengeMessage: 'Affiliates backend returned a challenge response'
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    if (import.meta.env.DEV) {
      const suffix = options.forceRefresh ? '?refresh=1' : '';
      return fetchLocalDevJson(`/__dev/affiliates${suffix}`, {
        signal: options.signal,
        errorMessage: 'Local Affiliates dev collector failed'
      });
    }
    throw error;
  }
}

export async function fetchAffiliateSeries(affiliate, { mode = 'brand', range = '90d', forceRefresh = false, signal = undefined } = {}) {
  try {
    return await booneToolsApi.get('/affiliates-series', {
      query: { affiliate, mode, range },
      cache: forceRefresh ? 'no-cache' : undefined,
      signal,
      errorMessage: ({ response }) => `Affiliate history failed (${response.status})`,
      challengeMessage: 'Affiliate history backend returned a challenge response'
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    if (import.meta.env.DEV) {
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
    throw error;
  }
}
