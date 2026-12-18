import { withAdvisoryLock } from '../db/lock.js';
import { notifyModelReady } from '../shared/live-events.js';
import { buildAndPublishReadModel } from '../shared/read-models.js';
import {
  SUPPLY_LOCK_KEY,
  SUPPLY_MODEL_KEY,
  SUPPLY_SCHEMA_VERSION,
  SUPPLY_TTL_MS,
  buildSupplyReadModel,
  ingestSupplyDailyHistory
} from '../shared/supply.js';

export async function runSupplyScheduler(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  const ingest = options.ingest || ingestSupplyDailyHistory;
  const publish = options.publish || buildAndPublishReadModel;
  const notify = options.notifyModelReady || notifyModelReady;

  return lockRunner(SUPPLY_LOCK_KEY, async (client) => {
    const ingestion = await ingest(client, {
      ...options,
      retryPartial: options.retryPartial !== false
    });

    const nowDate = typeof options.now === 'function' ? options.now() : (options.now || new Date());
    const utcHour = (nowDate instanceof Date ? nowDate : new Date(nowDate)).getUTCHours();
    // Check legacy zero-balance wallets once per day around the 00:20 UTC seal
    // (or whenever explicitly requested) to keep ordinary hourly runs at 26 calls.
    const includeLegacyWallets = options.includeLegacyWallets ?? (utcHour === 0 || ingestion.sealed_days > 0);

    const published = await publish({
      modelKey: SUPPLY_MODEL_KEY,
      schemaVersion: SUPPLY_SCHEMA_VERSION,
      ttlMs: SUPPLY_TTL_MS,
      client,
      now: typeof options.now === 'function' ? options.now : undefined,
      build: () => (options.buildReadModel || buildSupplyReadModel)(client, {
        ...options,
        includeLegacyWallets
      })
    });

    const height = published?.payload?.current?.height ?? null;
    const stamp = published?.publishedAt || published?.generatedAt || new Date().toISOString();
    await notify(client, {
      model: SUPPLY_MODEL_KEY,
      revision: `${stamp}#${height || 0}`,
      height
    }).catch(() => {});

    return {
      ...ingestion,
      include_legacy_wallets: includeLegacyWallets,
      published: Boolean(published?.ok ?? true),
      observed_days: published?.payload?.coverage?.observed_days ?? 0,
      cex_rune: published?.payload?.current?.cex_rune ?? null
    };
  });
}
