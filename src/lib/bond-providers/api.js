import { booneToolsApi } from '../api/boonetools.js';
import { thornode } from '../api/thornode.js';

/**
 * Fetches daily bond history (both total bond-module RUNE since 2021 and active
 * validator bond since Apr 2026, plus historical daily RUNE/USD price) from the
 * hosted Financials read model.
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

/**
 * Fetches the live THORChain bond module RUNE balance (`/thorchain/balance/module/bond`)
 * so today's live Total Bond point stays aligned with current chain state.
 * @param {{ signal?: AbortSignal, forceRefresh?: boolean }} [options]
 * @returns {Promise<number | null>}
 */
export async function fetchLiveBondModuleRune({ signal, forceRefresh = false } = {}) {
  const payload = await thornode.fetch('/thorchain/balance/module/bond', {
    cache: !forceRefresh,
    fetchOptions: signal ? { signal } : {}
  });
  const coins = Array.isArray(payload?.coins) ? payload.coins : [];
  const runeCoin = coins.find((coin) => String(coin?.denom || '').toLowerCase() === 'rune');
  const amount = Number(runeCoin?.amount);
  return Number.isFinite(amount) && amount > 0 ? amount / 1e8 : null;
}
