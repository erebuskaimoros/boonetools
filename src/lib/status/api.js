import { booneToolsApi } from '../api/boonetools.js';
import { thornode } from '../api/thornode.js';

export async function fetchNetworkSnapshot(options = {}) {
  return booneToolsApi.get('/network-snapshot', {
    forceRefresh: options.forceRefresh,
    query: options.forceRefresh ? { refresh: 1 } : undefined,
    errorMessage: ({ response }) => `Network snapshot failed (${response.status})`,
    challengeMessage: 'Network snapshot backend returned a challenge response'
  });
}

export async function fetchStatusDashboard(options = {}) {
  return booneToolsApi.get('/status-dashboard', {
    cache: options.forceRefresh ? 'no-cache' : undefined,
    errorMessage: ({ response }) => `Status dashboard failed (${response.status})`,
    challengeMessage: 'Status dashboard backend returned a challenge response'
  });
}

export async function fetchStatusLive(options = {}) {
  return booneToolsApi.get('/status-live', {
    cache: options.revalidate ? 'no-cache' : undefined,
    errorMessage: ({ response }) => `Live status failed (${response.status})`,
    challengeMessage: 'Live status backend returned a challenge response'
  });
}

export async function fetchBlockIntervals(options = {}) {
  return booneToolsApi.get('/block-production', {
    cache: 'no-store',
    query: {
      hours: options.hours || 24,
      after_height: options.afterHeight || undefined,
      limit: options.limit || undefined
    },
    signal: options.signal,
    errorMessage: ({ response }) => `Block interval history failed (${response.status})`,
    challengeMessage: 'Block interval backend returned a challenge response'
  });
}

export async function fetchStuckTransactions(options = {}) {
  return booneToolsApi.get('/stuck-transactions', {
    forceRefresh: options.forceRefresh,
    errorMessage: ({ response }) => `Stuck transaction scan failed (${response.status})`,
    challengeMessage: 'Stuck transaction backend returned a challenge response'
  });
}

const IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE = 200;

/**
 * Fetch live THORNode operational queues and state for the Status "In-flight" tab.
 * Uses Promise.allSettled so any single transient endpoint failure degrades gracefully
 * without blocking the rest of the tab.
 *
 * @param {{ forceRefresh?: boolean }} [options]
 */
export async function fetchStatusInFlight(options = {}) {
  const fetchOptions = {
    cache: !options.forceRefresh,
    timeoutMs: 12_000
  };

  /** @type {Array<{ key: string, run: () => Promise<any> }>} */
  const requests = [
    { key: 'queueSummary', run: () => thornode.fetch('/thorchain/queue', fetchOptions) },
    { key: 'streamingSwaps', run: () => thornode.fetch('/thorchain/swaps/streaming', fetchOptions) },
    { key: 'queueSwaps', run: () => thornode.fetch('/thorchain/queue/swap', fetchOptions) },
    { key: 'limitSummary', run: () => thornode.fetch('/thorchain/queue/limit_swaps/summary', fetchOptions) },
    { key: 'limitSwaps', run: () => thornode.fetch(`/thorchain/queue/limit_swaps?limit=${IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE}&offset=0`, fetchOptions) },
    { key: 'outboundQueue', run: () => thornode.fetch('/thorchain/queue/outbound', fetchOptions) },
    { key: 'scheduledOutbounds', run: () => thornode.fetch('/thorchain/queue/scheduled', fetchOptions) },
    { key: 'blameNodes', run: () => thornode.fetch('/thorchain/blame/nodes', fetchOptions) },
    { key: 'mimir', run: () => thornode.fetch('/thorchain/mimir', fetchOptions) },
    { key: 'inboundAddresses', run: () => thornode.fetch('/thorchain/inbound_addresses', fetchOptions) },
    { key: 'pools', run: () => thornode.fetch('/thorchain/pools', fetchOptions) },
    { key: 'network', run: () => thornode.fetch('/thorchain/network', fetchOptions) }
  ];

  const settled = await Promise.allSettled(requests.map((req) => req.run()));

  /** @type {Record<string, any>} */
  const raw = {};
  /** @type {string[]} */
  const warnings = [];
  let succeededCount = 0;

  settled.forEach((result, index) => {
    const { key } = requests[index];
    if (result.status === 'fulfilled') {
      raw[key] = result.value;
      succeededCount += 1;
    } else {
      raw[key] = null;
      warnings.push(`${key}: ${result.reason?.message || 'unavailable'}`);
    }
  });

  if (succeededCount === 0) {
    throw new Error('Unable to load live in-flight queue data from THORNode.');
  }

  // If there are more than 200 standing limit swaps, fetch one additional page cleanly.
  if (raw.limitSwaps?.pagination?.has_next && Array.isArray(raw.limitSwaps.limit_swaps)) {
    try {
      const page2 = await thornode.fetch(
        `/thorchain/queue/limit_swaps?limit=${IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE}&offset=${IN_FLIGHT_LIMIT_SWAPS_PAGE_SIZE}`,
        fetchOptions
      );
      if (Array.isArray(page2?.limit_swaps)) {
        raw.limitSwaps = {
          ...raw.limitSwaps,
          limit_swaps: [...raw.limitSwaps.limit_swaps, ...page2.limit_swaps],
          pagination: page2.pagination || raw.limitSwaps.pagination
        };
      }
    } catch {
      // Page 1 is already populated; ignore optional page 2 failure.
    }
  }

  return {
    raw,
    warnings,
    fetchedAtMs: Date.now()
  };
}
