import { withAdvisoryLock } from '../db/lock.js';
import { config } from '../lib/config.js';
import { assertProviderAvailable, ProviderCooldownError } from '../shared/provider-cooldown.js';
import {
  loadPoolDislocationRecentGapRepairPlan,
  runPoolDislocationHistoricalBackfill
} from '../shared/pool-dislocation-backfill.js';

const LOCK_KEY = 'boonetools:pool-dislocation-backfill';

export async function runPoolDislocationRepair(options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  const checkArchiveAvailable = options.assertProviderAvailable || assertProviderAvailable;
  const archiveBase = options.archiveBase || config.thornodeArchiveUrl || config.poolDislocationThornodeUrls[0] || '';
  const result = await lockRunner(LOCK_KEY, async (client) => {
    if (archiveBase && options.skipCooldownGate !== true && (options.assertProviderAvailable || client?.query)) {
      try {
        await checkArchiveAvailable(archiveBase, {
          client,
          enabled: options.sharedCooldown ?? config.providerCooldownEnabled,
          scope: 'market-snapshots',
          recoveryJitterMs: 0
        });
      } catch (error) {
        if (error instanceof ProviderCooldownError || error?.name === 'ProviderCooldownError') {
          return {
            skipped: true,
            reason: 'primary_archive_cooling_down',
            providerKey: error.providerKey || null,
            blockedUntil: error.blockedUntil || null
          };
        }
        throw error;
      }
    }
    try {
      return await (options.repair || runPoolDislocationHistoricalBackfill)(client, {
        ...options,
        loadPlan: options.loadPlan || loadPoolDislocationRecentGapRepairPlan,
        lookbackHours: options.lookbackHours ?? config.poolDislocationRepairLookbackHours,
        maxBuckets: options.maxBuckets ?? config.poolDislocationRepairMaxBuckets,
        retryAttempts: options.retryAttempts ?? config.poolDislocationRepairRetryAttempts,
        retryBaseDelayMs: options.retryBaseDelayMs ?? config.poolDislocationRepairRetryBaseDelayMs,
        retryMaxDelayMs: options.retryMaxDelayMs ?? config.poolDislocationRepairRetryMaxDelayMs,
        retryOnCooldown: options.retryOnCooldown ?? false
      });
    } catch (error) {
      if (error instanceof ProviderCooldownError || error?.name === 'ProviderCooldownError' || Number(error?.status) === 429) {
        return {
          skipped: true,
          reason: 'provider_rate_limited',
          error: error.message || String(error)
        };
      }
      throw error;
    }
  });
  if (result?.skipped) return result;
  return { ok: true, ...result };
}
