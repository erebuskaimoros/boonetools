import { withAdvisoryLock, withAdvisoryLockRetry } from '../db/lock.js';
import { notifyModelReady } from '../shared/live-events.js';
import { buildAndPublishReadModel } from '../shared/read-models.js';
import { ingestPoolAnalysisHistory } from '../shared/pool-analysis-ingestion.js';
import {
  POOL_ANALYSIS_MODEL_KEY,
  POOL_ANALYSIS_SCHEMA_VERSION,
  POOL_ANALYSIS_TTL_MS,
  buildPoolAnalysisReadModel
} from '../shared/pool-analysis.js';

export const POOL_ANALYSIS_LOCK_KEY = 'boonetools:pool-analysis';
const LOCK_KEY = POOL_ANALYSIS_LOCK_KEY;

async function publishAndNotify(client, options = {}) {
  const published = await (options.publish || buildAndPublishReadModel)({
    modelKey: POOL_ANALYSIS_MODEL_KEY,
    schemaVersion: POOL_ANALYSIS_SCHEMA_VERSION,
    ttlMs: POOL_ANALYSIS_TTL_MS,
    client,
    now: typeof options.now === 'function' ? options.now : options.now ? () => new Date(options.now) : undefined,
    build: () => (options.buildReadModel || buildPoolAnalysisReadModel)(client, options)
  });
  const modelPayload = published?.model?.payload || null;
  const revision = modelPayload?.model_revision
    || modelPayload?.live?.model_revision
    || published?.model?.etag
    || published?.model?.generatedAt
    || null;
  const throughHeight = modelPayload?.live?.through_height ?? null;
  let notified = false;
  if (published?.ok !== false && revision && options.notify !== false) {
    const notifyFn = typeof options.notify === 'function' ? options.notify : notifyModelReady;
    const canNotify = typeof options.notify === 'function' || (client && typeof client.query === 'function');
    if (canNotify) {
      const notifyResult = await notifyFn(client, {
        model: POOL_ANALYSIS_MODEL_KEY,
        revision,
        height: throughHeight,
        committedAt: published?.model?.publishedAt || published?.model?.generatedAt || undefined,
        meta: {
          live_overlay: Boolean(modelPayload?.live?.active),
          base_cutoff: modelPayload?.live?.base_cutoff ?? null,
          through_time: modelPayload?.live?.through_time ?? null,
          depth_as_of: modelPayload?.depth_as_of ?? modelPayload?.live?.depth_as_of ?? null
        }
      });
      notified = Boolean(notifyResult?.notified ?? notifyResult?.ok);
    }
  }
  return {
    published: Boolean(published?.ok ?? true),
    revision,
    height: throughHeight,
    notified,
    model: published?.model || null
  };
}

async function ingestAndPublish(client, options = {}) {
  const ingestion = await (options.ingest || ingestPoolAnalysisHistory)(client, { ...options, rolling: true });
  const pub = await publishAndNotify(client, options);
  return {
    ...ingestion,
    published: pub.published,
    revision: pub.revision,
    height: pub.height,
    notified: pub.notified
  };
}

/**
 * Lightweight 30s read-model-only rebuild path (`M5`): acquires the same
 * publication advisory lock (`boonetools:pool-analysis`) to rebuild
 * `pool-analysis:v2` strictly from local Postgres + `thornode-core:v1` (0
 * external HTTP calls, no 15m ingestion), then emits `model_ready` post-commit.
 */
export async function refreshPoolAnalysisReadModelOnly(options = {}) {
  return (options.lockRunner || withAdvisoryLock)(
    LOCK_KEY,
    async (client) => {
      const pub = await publishAndNotify(client, options);
      return {
        ok: pub.published,
        mode: 'read-model-only',
        published: pub.published,
        revision: pub.revision,
        height: pub.height,
        notified: pub.notified
      };
    }
  );
}

export async function runPoolAnalysisScheduler(options = {}) {
  const argv = Array.isArray(options.argv) ? options.argv : process.argv;
  const readModelOnly = options.refreshReadModelOnly === true
    || (options.refreshReadModelOnly !== false && argv.includes('--refresh-read-model-only'));
  if (readModelOnly) {
    return refreshPoolAnalysisReadModelOnly(options);
  }
  return withAdvisoryLockRetry(
    LOCK_KEY,
    (client) => ingestAndPublish(client, options),
    {
      lockRunner: options.lockRunner,
      maxWaitMs: options.lockWaitMs ?? 15_000,
      retryIntervalMs: options.lockRetryIntervalMs ?? 250,
      sleep: options.sleep,
      now: options.lockNow
    }
  );
}

export async function runPoolAnalysisBackfill(options = {}) {
  return withAdvisoryLockRetry(
    LOCK_KEY,
    (client) => ingestAndPublish(client, { ...options, full: true }),
    {
      lockRunner: options.lockRunner,
      maxWaitMs: options.lockWaitMs ?? 15_000,
      retryIntervalMs: options.lockRetryIntervalMs ?? 250,
      sleep: options.sleep,
      now: options.lockNow
    }
  );
}
