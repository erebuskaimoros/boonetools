import { booneToolsApi } from '../api/boonetools.js';

export async function fetchSupplyDashboard(options = {}) {
  if (import.meta.env?.DEV && typeof fetch === 'function') {
    const query = options.forceRefresh ? `?ts=${Date.now()}` : '';
    const response = await fetch(`/__dev/supply${query}`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    if (response.ok) {
      return response.json();
    }
  }
  return booneToolsApi.get('/supply', {
    cache: options.forceRefresh ? 'no-cache' : undefined,
    errorMessage: ({ response }) => `Supply data failed (${response.status})`,
    challengeMessage: 'Supply backend returned a challenge response'
  });
}
