import { booneToolsApi } from '../api/boonetools.js';

function normalizeRevision(revision) {
  const trimmed = String(revision ?? '').trim();
  return trimmed || undefined;
}

export async function fetchNodeVotesDashboard(options = {}) {
  const rev = normalizeRevision(options.revision);
  return booneToolsApi.get('/node-votes-summary', {
    cache: (options.forceRefresh || rev) ? 'no-cache' : undefined,
    query: {
      days: options.days || undefined,
      rev
    },
    errorMessage: ({ response }) => `Node vote backend request failed (${response.status})`,
    challengeMessage: 'Node vote backend returned a challenge response'
  });
}

export async function fetchNodeVoteDetails(key, options = {}) {
  const rev = normalizeRevision(options.revision);
  return booneToolsApi.get('/node-votes/vote', {
    cache: (options.forceRefresh || rev) ? 'no-cache' : undefined,
    query: {
      key,
      cursor: options.cursor,
      limit: options.limit,
      rev
    },
    errorMessage: ({ response }) => `Node vote detail request failed (${response.status})`,
    challengeMessage: 'Node vote backend returned a challenge response'
  });
}

export async function fetchNodeVoteNodeDetails(address, options = {}) {
  const rev = normalizeRevision(options.revision);
  return booneToolsApi.get('/node-votes/node', {
    cache: (options.forceRefresh || rev) ? 'no-cache' : undefined,
    query: {
      address,
      cursor: options.cursor,
      limit: options.limit,
      rev
    },
    errorMessage: ({ response }) => `Node vote detail request failed (${response.status})`,
    challengeMessage: 'Node vote backend returned a challenge response'
  });
}
