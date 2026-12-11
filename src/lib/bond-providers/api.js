import { booneToolsApi } from '../api/boonetools.js';

/**
 * Fetches daily active bond history (RUNE + historical daily RUNE/USD price)
 * from the hosted Financials read model so both dev and production render the
 * complete saved bond ledger.
 * @param {string} [range='1y']
 * @param {{ signal?: AbortSignal, forceRefresh?: boolean }} [options]
 */
export async function fetchBondHistory(range = '1y', { signal, forceRefresh = false } = {}) {
  return booneToolsApi.get('/financials', {
    query: { range },
    cache: forceRefresh ? 'no-cache' : undefined,
    signal,
    errorMessage: ({ response }) => `Bond history failed (${response.status})`,
    challengeMessage: 'Bond history backend returned a challenge response'
  });
}
