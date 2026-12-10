import { withAdvisoryLock, withAdvisoryLockRetry } from '../db/lock.js';
import { notifyModelReady } from '../shared/live-events.js';
import { buildAndPublishReadModel } from '../shared/read-models.js';
import { ingestAffiliatesHistory } from '../shared/affiliates-ingestion.js';
import {
  pruneAffiliatesWsBlocks,
  repairAffiliatesWsDayGaps,
  repairAffiliatesWsRolling24hGaps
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

async function runWsGapRepairs(client, {
  day,
  maxBlocks,
  repairWsGaps = repairAffiliatesWsDayGaps,
  repairRollingGaps = repairAffiliatesWsRolling24hGaps,
  log = (msg) => console.warn(msg)
} = {}) {
  const totalBudget = Math.max(1, Math.min(20_000, Math.trunc(Number(maxBlocks) || 300)));
  let dayRepair = null;
  let rollingRepair = null;
  let error = null;

  try {
    dayRepair = await repairWsGaps(client, {
      day,
      maxBlocks: totalBudget,
      log
    });
  } catch (err) {
    error = err?.message || String(err);
    log(`Affiliates WS day gap repair failed for ${day}: ${error}`);
  }

  const remainingBudget = totalBudget - Math.max(0, Number(dayRepair?.repaired || 0));
  if (!error && dayRepair?.ok !== false && Number(dayRepair?.remaining || 0) === 0 && remainingBudget > 0) {
    try {
      rollingRepair = await repairRollingGaps(client, {
        maxBlocks: remainingBudget,
        log
      });
    } catch (err) {
      error = err?.message || String(err);
      log(`Affiliates WS rolling-24h gap repair failed: ${error}`);
    }
  }

  return {
    ok: !error && dayRepair?.ok !== false && rollingRepair?.ok !== false,
    day: dayRepair,
    rolling24h: rollingRepair,
    repaired: Math.max(0, Number(dayRepair?.repaired || 0)) + Math.max(0, Number(rollingRepair?.repaired || 0)),
    ...(error ? { error } : {})
  };
}

async function ingestAndPublish(client, options = {}) {
  const ingestion = await (options.ingest || ingestAffiliatesHistory)(client, options);
  const todayUtc = resolveNowDate(options.now).toISOString().slice(0, 10);
  const log = typeof options.log === 'function' ? options.log : (msg) => console.warn(msg);

  let wsRepair = null;
  if (options.repairWs !== false && client && typeof client.query === 'function') {
    wsRepair = await runWsGapRepairs(client, {
      day: todayUtc,
      maxBlocks: options.wsRepairMaxBlocks ?? (options.full ? 2000 : 400),
      repairWsGaps: options.repairWsGaps || repairAffiliatesWsDayGaps,
      repairRollingGaps: options.repairRollingGaps || repairAffiliatesWsRolling24hGaps,
      log
    });
    try {
      await (options.pruneWsBlocks || pruneAffiliatesWsBlocks)(client, {
        now: () => resolveNowDate(options.now).getTime()
      });
    } catch (err) {
      log(`Affiliates WS block pruning failed: ${err?.message || err}`);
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
    const log = typeof options.log === 'function' ? options.log : (msg) => console.warn(msg);
    return withAdvisoryLockRetry(
      AFFILIATES_LOCK_KEY,
      async (client) => {
        const todayUtc = resolveNowDate(options.now).toISOString().slice(0, 10);
        const wsRepair = await runWsGapRepairs(client, {
          day: todayUtc,
          maxBlocks: options.wsRepairMaxBlocks ?? 20_000,
          repairWsGaps: options.repairWsGaps || repairAffiliatesWsDayGaps,
          repairRollingGaps: options.repairRollingGaps || repairAffiliatesWsRolling24hGaps,
          log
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
