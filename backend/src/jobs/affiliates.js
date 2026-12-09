import { withAdvisoryLock, withAdvisoryLockRetry } from '../db/lock.js';
import { notifyModelReady } from '../shared/live-events.js';
import { buildAndPublishReadModel } from '../shared/read-models.js';
import { ingestAffiliatesHistory } from '../shared/affiliates-ingestion.js';
import {
  pruneAffiliatesWsBlocks,
  repairAffiliatesWsDayGaps
} from '../shared/affiliates-block-events.js';
import {
  AFFILIATES_MODEL_KEY,
  AFFILIATES_SCHEMA_VERSION,
  AFFILIATES_TTL_MS,
  buildAffiliatesReadModel
} from '../shared/affiliates.js';

export const AFFILIATES_LOCK_KEY = 'boonetools:affiliates';

function resolveNowDate(now) {
  if (typeof now === 'function') return new Date(now());
  if (now instanceof Date) return now;
  return new Date(now || Date.now());
}

async function publishAndNotify(client, options = {}) {
  const published = await (options.publish || buildAndPublishReadModel)({
    modelKey: AFFILIATES_MODEL_KEY,
    schemaVersion: AFFILIATES_SCHEMA_VERSION,
    ttlMs: AFFILIATES_TTL_MS,
    client,
    now: typeof options.now === 'function'
      ? options.now
      : options.now
        ? () => new Date(options.now)
        : undefined,
    build: () => (options.buildReadModel || buildAffiliatesReadModel)(client, options)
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
        model: AFFILIATES_MODEL_KEY,
        revision,
        height: throughHeight,
        committedAt: published?.model?.publishedAt || published?.model?.generatedAt || undefined,
        meta: {
          live_overlay: Boolean(modelPayload?.live?.active),
          through_time: modelPayload?.live?.through_time ?? null,
          day: modelPayload?.live?.day ?? null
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
  const ingestion = await (options.ingest || ingestAffiliatesHistory)(client, options);
  const todayUtc = resolveNowDate(options.now).toISOString().slice(0, 10);

  let wsRepair = null;
  if (options.repairWs !== false && client && typeof client.query === 'function') {
    try {
      wsRepair = await (options.repairWsGaps || repairAffiliatesWsDayGaps)(client, {
        day: todayUtc,
        maxBlocks: options.wsRepairMaxBlocks ?? (options.full ? 2000 : 300)
      });
    } catch {
      // Best-effort WS gap repair never blocks Midgard ingestion.
    }
    try {
      await (options.pruneWsBlocks || pruneAffiliatesWsBlocks)(client, {
        now: () => resolveNowDate(options.now).getTime()
      });
    } catch {
      // Best-effort 48h pruning.
    }
  }

  const pub = await publishAndNotify(client, options);
  return {
    ...ingestion,
    wsRepair,
    published: pub.published,
    revision: pub.revision,
    height: pub.height,
    notified: pub.notified
  };
}

/**
 * Lightweight 30s local-Postgres-only read-model rebuild path: acquires the
 * publication advisory lock (`boonetools:affiliates`) non-blockingly to
 * rebuild `affiliates:v1` with the latest WS intraday block overlay (0
 * external HTTP calls) and emits `model_ready` post-commit.
 */
export async function refreshAffiliatesReadModelOnly(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  return lockRunner(AFFILIATES_LOCK_KEY, async (client) => {
    const pub = await publishAndNotify(client, options);
    return {
      ok: pub.published,
      mode: 'read-model-only',
      published: pub.published,
      revision: pub.revision,
      height: pub.height,
      notified: pub.notified
    };
  });
}

export async function runAffiliatesScheduler(options = {}) {
  const argv = Array.isArray(options.argv) ? options.argv : process.argv;
  const readModelOnly = options.refreshReadModelOnly === true
    || (options.refreshReadModelOnly !== false && argv.includes('--refresh-read-model-only'));
  if (readModelOnly) {
    return refreshAffiliatesReadModelOnly(options);
  }
  const repairWsOnly = options.repairWsOnly === true
    || (options.repairWsOnly !== false && argv.includes('--repair-ws'));
  if (repairWsOnly) {
    return withAdvisoryLockRetry(
      AFFILIATES_LOCK_KEY,
      async (client) => {
        const todayUtc = resolveNowDate(options.now).toISOString().slice(0, 10);
        const wsRepair = await (options.repairWsGaps || repairAffiliatesWsDayGaps)(client, {
          day: todayUtc,
          maxBlocks: options.wsRepairMaxBlocks ?? 20_000
        });
        const pub = await publishAndNotify(client, options);
        return { ok: Boolean(wsRepair?.ok), mode: 'repair-ws', wsRepair, ...pub };
      },
      {
        lockRunner: options.lockRunner,
        maxWaitMs: options.lockWaitMs ?? 15_000,
        retryIntervalMs: options.lockRetryIntervalMs ?? 250
      }
    );
  }
  return withAdvisoryLockRetry(
    AFFILIATES_LOCK_KEY,
    (client) => ingestAndPublish(client, options),
    {
      lockRunner: options.lockRunner,
      maxWaitMs: options.lockWaitMs ?? 15_000,
      retryIntervalMs: options.lockRetryIntervalMs ?? 250
    }
  );
}

export async function runAffiliatesBackfill(options = {}) {
  return withAdvisoryLockRetry(
    AFFILIATES_LOCK_KEY,
    (client) => ingestAndPublish(client, { ...options, full: true }),
    {
      lockRunner: options.lockRunner,
      maxWaitMs: options.lockWaitMs ?? 15_000,
      retryIntervalMs: options.lockRetryIntervalMs ?? 250
    }
  );
}
