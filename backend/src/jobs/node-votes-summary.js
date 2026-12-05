import { withAdvisoryLock } from '../db/lock.js';
import { ANALYTICS_READ_MODEL_KEYS } from '../shared/analytics-read-model-keys.js';
import { notifyModelReady } from '../shared/live-events.js';
import {
  buildNodeVotesModelRevision,
  refreshNodeVotesReadModel
} from '../shared/node-votes-read-model.js';
import { getReadModel } from '../shared/read-models.js';

export const NODE_VOTES_SUMMARY_LOCK_KEY = 'boonetools:node-votes-summary';

async function resolveNotifyClient(options = {}) {
  if (options.notifyClient !== undefined) return options.notifyClient;
  if (options.lockRunner || options.refresh) return null;
  const { pool } = await import('../db/pool.js');
  return pool;
}

export async function runNodeVotesSummary(options = {}) {
  const {
    lockRunner = withAdvisoryLock,
    refresh = refreshNodeVotesReadModel,
    readModel = getReadModel,
    notify = true,
    notifyClient,
    notifyModelReady: notifyModelReadyFn = notifyModelReady,
    ...refreshOptions
  } = options;

  const result = await lockRunner(NODE_VOTES_SUMMARY_LOCK_KEY, async (client) => {
    try {
      const refreshed = await refresh({ ...refreshOptions, client });
      if (!refreshed || typeof refreshed !== 'object') return refreshed;
      if (!Object.hasOwn(refreshed, 'committed') && !refreshed.model && !refreshed.skipped) {
        return refreshed;
      }
      const committed = Object.hasOwn(refreshed, 'committed')
        ? Boolean(refreshed.committed)
        : Boolean(!refreshed.skipped && refreshed.model);
      return {
        ...refreshed,
        committed,
        revision: refreshed.revision || buildNodeVotesModelRevision(refreshed.model)
      };
    } catch (error) {
      const previous = await readModel(ANALYTICS_READ_MODEL_KEYS.nodeVotes, {
        client,
        allowStale: true
      }).catch(() => null);
      const usable = previous?.payload?.chain_state?.complete === true
        && Array.isArray(previous?.payload?.by_vote)
        && Array.isArray(previous?.payload?.by_node);
      if (!usable) throw error;
      return {
        ok: true,
        skipped: true,
        committed: false,
        stale: true,
        reason: 'preserved_last_good',
        error: error?.message || String(error),
        revision: buildNodeVotesModelRevision(previous),
        model: previous
      };
    }
  });

  if (result?.skipped === true && result?.reason === 'lock_not_acquired') {
    return {
      ...result,
      committed: false,
      revision: null,
      model: null
    };
  }

  if (result?.committed === true && notify !== false && result.revision) {
    const targetClient = await resolveNotifyClient({
      notifyClient,
      lockRunner: options.lockRunner,
      refresh: options.refresh
    });
    if (targetClient || options.notifyModelReady) {
      await notifyModelReadyFn(targetClient, {
        model: ANALYTICS_READ_MODEL_KEYS.nodeVotes,
        revision: result.revision,
        height: Number(result.model?.payload?.stats?.latest_height) || null,
        committedAt: result.model?.publishedAt || result.model?.generatedAt || new Date().toISOString(),
        meta: { source: 'timer' }
      });
    }
  }

  return result;
}
