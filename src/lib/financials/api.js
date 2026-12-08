import { booneToolsApi } from '../api/boonetools.js';
import { localTimeZone } from '../utils/datetime.js';

/** @param {string} range @param {{ signal?: AbortSignal, bucket?: string }} [options] */
export async function fetchFinancials(range, { signal, bucket = 'day' } = {}) {
  const query = { range, ...(bucket === 'hour' ? { bucket } : {}) };
  if (import.meta.env.DEV) {
    const response = await fetch(`/__financials?${new URLSearchParams(query)}`, { signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Financials returned HTTP ${response.status}`);
    return data;
  }
  return booneToolsApi.get('/financials', { query, signal,
    errorMessage: ({ response }) => `Financials snapshot failed (${response.status})` });
}

/** @param {string} day @param {{ signal?: AbortSignal, timeZone?: string }} [options] */
export async function fetchFinancialDay(day, { signal, timeZone = localTimeZone() } = {}) {
  const query = { day, timeZone };
  if (import.meta.env?.DEV) {
    const response = await fetch(`/__financials?${new URLSearchParams(query)}`, { signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Day details returned HTTP ${response.status}`);
    return data;
  }
  return booneToolsApi.get('/financials', { query, signal,
    errorMessage: ({ response }) => `Day details failed (${response.status})` });
}

/** Swap volume between chains for one local day. Always read from the hosted
 * backend: the local dev service has no saved swap ledger.
 * @param {string} day @param {{ signal?: AbortSignal, timeZone?: string }} [options] */
export async function fetchFinancialChainFlows(day, { signal, timeZone = localTimeZone() } = {}) {
  return booneToolsApi.get('/financials', { query: { day, timeZone, view: 'chain-flows' }, signal,
    errorMessage: ({ response }) => `Chain flows failed (${response.status})` });
}

/** Multi-grain drill-down details (`hour`, `day`, `week`, `month`).
 * `day` preserves local timezone and dev-proxy behavior; other grains read
 * directly from the hosted Postgres-backed endpoint.
 * @param {string} period @param {string} start @param {{ signal?: AbortSignal, timeZone?: string }} [options] */
export async function fetchFinancialPeriod(period, start, { signal, timeZone = localTimeZone() } = {}) {
  const normalized = String(period || 'day').trim().toLowerCase();
  if (normalized === 'day') return fetchFinancialDay(start, { signal, timeZone });
  const label = normalized[0].toUpperCase() + normalized.slice(1);
  return booneToolsApi.get('/financials', {
    query: { period: normalized, start },
    signal,
    errorMessage: ({ response }) => `${label} details failed (${response.status})`
  });
}

/** Multi-grain chain flows (`hour`, `day`, `week`, `month`).
 * @param {string} period @param {string} start @param {{ signal?: AbortSignal, timeZone?: string }} [options] */
export async function fetchFinancialPeriodChainFlows(period, start, { signal, timeZone = localTimeZone() } = {}) {
  const normalized = String(period || 'day').trim().toLowerCase();
  if (normalized === 'day') return fetchFinancialChainFlows(start, { signal, timeZone });
  return booneToolsApi.get('/financials', {
    query: { period: normalized, start, view: 'chain-flows' },
    signal,
    errorMessage: ({ response }) => `Chain flows failed (${response.status})`
  });
}
