import { booneToolsApi } from '../api/boonetools.js';
import { loadCoreSnapshotField } from '../api/core-snapshot.js';

export async function fetchSystemIncomePol(options = {}) {
  return booneToolsApi.get('/pol-tracker', {
    cache: options.forceRefresh ? 'no-cache' : undefined,
    errorMessage: ({ response }) => `System Income POL failed (${response.status})`,
    challengeMessage: 'System Income POL backend returned a challenge response'
  });
}

// Fallback used only when the /pol-tracker read model does not yet include
// `fee_snapshot_race` (for example during local dev against an older backend).
export async function fetchSystemIncomePolRaceFallback(options = {}) {
  const forceRefresh = Boolean(options.forceRefresh);
  const [pools, mimir, constants, lastblock, network] = await Promise.all([
    loadCoreSnapshotField('pools', {}, { forceRefresh }),
    loadCoreSnapshotField('mimir', {}, { forceRefresh }),
    loadCoreSnapshotField('constants', {}, { forceRefresh }),
    loadCoreSnapshotField('lastblock', {}, { forceRefresh }),
    loadCoreSnapshotField('network', {}, { forceRefresh })
  ]);
  return {
    pools,
    mimir,
    constants,
    lastblock,
    network,
    asOf: new Date().toISOString()
  };
}
