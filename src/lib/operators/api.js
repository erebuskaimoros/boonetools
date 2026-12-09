import { booneToolsApi } from '../api/boonetools.js';
import { fetchNetworkSnapshot } from '../status/api.js';
import { fetchNodeVotesDashboard } from '../node-votes/api.js';
import { CONSENSUS_RESPONSE_METHODOLOGY_VERSION } from '../../../shared/node-votes/consensus-response.js';

export async function fetchOperatorLeaderboard(options = {}) {
  return booneToolsApi.get('/nodeop-leaderboard', {
    forceRefresh: options.forceRefresh,
    query: {
      windows: options.windows ?? 10,
      min_participation: options.minParticipation ?? 1
    },
    errorMessage: ({ response }) => `Node operator leaderboard failed (${response.status})`,
    challengeMessage: 'Node operator leaderboard returned a challenge response'
  });
}

async function fetchVoteResponseSource(options = {}) {
  const summary = await fetchNodeVotesDashboard({ forceRefresh: options.forceRefresh });
  if (
    summary?.consensus_response?.by_operator
    && Number(summary.consensus_response.methodology_version) >= CONSENSUS_RESPONSE_METHODOLOGY_VERSION
  ) {
    return {
      summary,
      consensusResponse: summary.consensus_response,
      legacyVotes: null,
      error: ''
    };
  }

  // Compatibility fallback before backend read model includes v2 `consensus_response`:
  // read the full `/node-votes` payload once so the shared pure calculator can
  // compute exact active-at-launch 2/3-consensus operator response times locally.
  try {
    const legacyVotes = await booneToolsApi.get('/node-votes', {
      cache: options.forceRefresh ? 'no-cache' : undefined,
      errorMessage: ({ response }) => `Node votes history failed (${response.status})`,
      challengeMessage: 'Node votes backend returned a challenge response'
    });
    const precomputed = Number(legacyVotes?.consensus_response?.methodology_version) >= CONSENSUS_RESPONSE_METHODOLOGY_VERSION
      ? legacyVotes.consensus_response
      : null;
    return {
      summary,
      consensusResponse: precomputed,
      legacyVotes,
      error: ''
    };
  } catch {
    return {
      summary,
      consensusResponse: null,
      legacyVotes: null,
      error: ''
    };
  }
}

/**
 * Load all sources needed for the Operators matrix.
 * `/network-snapshot` is authoritative/required; vote response and 10-churn
 * slash history enrich the table and degrade gracefully if warming.
 */
export async function fetchOperatorsBundle(options = {}) {
  const [snapshot, votesRes, leaderboardRes] = await Promise.all([
    fetchNetworkSnapshot({ forceRefresh: options.forceRefresh }),
    fetchVoteResponseSource({ forceRefresh: options.forceRefresh }).catch((err) => ({
      summary: null,
      consensusResponse: null,
      legacyVotes: null,
      error: err?.message || 'Vote history unavailable'
    })),
    fetchOperatorLeaderboard({ forceRefresh: options.forceRefresh }).catch((err) => ({
      error: err?.message || 'Slash history unavailable'
    }))
  ]);

  return {
    snapshot,
    votesSummary: votesRes?.summary || null,
    consensusResponse: votesRes?.consensusResponse || null,
    legacyVotes: votesRes?.legacyVotes || null,
    votesError: votesRes?.error || '',
    leaderboard: leaderboardRes && !leaderboardRes.error ? leaderboardRes : null,
    leaderboardError: leaderboardRes?.error || ''
  };
}
