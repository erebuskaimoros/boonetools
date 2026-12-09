import { withAdvisoryLock } from '../db/lock.js';
import { buildAndPublishReadModel } from '../shared/read-models.js';
import { ingestAffiliatesHistory } from '../shared/affiliates-ingestion.js';
import {
  AFFILIATES_MODEL_KEY,
  AFFILIATES_SCHEMA_VERSION,
  AFFILIATES_TTL_MS,
  buildAffiliatesReadModel
} from '../shared/affiliates.js';

export const AFFILIATES_LOCK_KEY = 'boonetools:affiliates';

async function ingestAndPublish(client, options = {}) {
  const ingestion = await (options.ingest || ingestAffiliatesHistory)(client, options);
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
  return {
    ...ingestion,
    published: Boolean(published?.ok ?? true)
  };
}

export async function runAffiliatesScheduler(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  return lockRunner(AFFILIATES_LOCK_KEY, (client) => ingestAndPublish(client, options));
}

export async function runAffiliatesBackfill(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  return lockRunner(AFFILIATES_LOCK_KEY, (client) => ingestAndPublish(client, { ...options, full: true }));
}
