import { COMPARISON_MODEL_KEY, COMPARISON_REFRESH_MS, comparisonStartDay, dayOf, dayTime, hasComparisonData, nextDay } from '../../../shared/protocol-fee-comparison/model.js';
import { withAdvisoryLock } from '../db/lock.js';
import { requestFromProviders } from '../lib/provider-client.js';
import { loadAcquisition, saveAcquisition } from '../shared/acquisition-cache.js';
import { providerLifecycleHooks } from '../shared/provider-cooldown.js';
import { getReadModel, publishReadModel } from '../shared/read-models.js';
import { buildComparisonPayload, collectComparison, emptyComparisonCache } from '../protocol-fee-comparison/collector.js';
import { createComparisonRequest } from '../../../shared/protocol-fee-comparison/request.js';
import { readFinancialRewardAccountingDays } from '../shared/financials-reward-source.js';
import { FINANCIALS_DAILY_EARNINGS_NAMESPACE } from './financials.js';
import { fetchMidgardHealth } from '../shared/midgard.js';
import { config } from '../lib/config.js';
import { createBackendProviderServices } from '../lib/provider-services.js';

export function comparisonRequest(client, { transport = requestFromProviders, midgardBases = config.midgardUrls,
  sharedHealth = fetchMidgardHealth } = {}) {
  const baseRequest = createComparisonRequest({ transport,
    services: createBackendProviderServices({ transport, services: { midgard: midgardBases } }),
    hooks: client ? providerLifecycleHooks({ client, scope: 'protocol-fee-comparison' }) : {} });
  return (route, options = {}) => {
    if (route === '/health' && options?.service === 'midgard'
      && client && typeof client.query === 'function' && typeof sharedHealth === 'function') {
      return sharedHealth(client, {
        bases: midgardBases,
        signal: options.signal,
        fetchMidgard: () => baseRequest('/health', options)
      });
    }
    return baseRequest(route, options);
  };
}

export async function runProtocolFeeComparison(options = {}) {
  return (options.lockRunner || withAdvisoryLock)('boonetools:protocol-fee-comparison', async (client) => {
    const now = options.now ?? Date.now();
    const cached = await loadAcquisition(client, COMPARISON_MODEL_KEY, 'collector', { allowStale: true });
    const cache = cached?.payload || emptyComparisonCache();
    const sharedEarningsObs = options.rebuildOnly ? null
      : await loadAcquisition(client, FINANCIALS_DAILY_EARNINGS_NAMESPACE, 'completed', { allowStale: true }).catch(() => null);
    const sharedThorchainEarnings = options.sharedThorchainEarnings ?? (
      sharedEarningsObs?.payload?.schema === FINANCIALS_DAILY_EARNINGS_NAMESPACE
      && sharedEarningsObs.payload.days && typeof sharedEarningsObs.payload.days === 'object'
        ? sharedEarningsObs.payload.days : null
    );
    // Share the finalized reward ledger with Financials. This read-only overlay
    // neither refetches blocks nor rewrites immutable Midgard observations.
    const rewardAccounting = await (options.rewardAccountingReader || readFinancialRewardAccountingDays)(client, {
      from: dayTime(comparisonStartDay(now)) / 1000, through: dayTime(dayOf(now)) / 1000
    });
    const checkpointPayload = (current, asOf = new Date(now).toISOString()) => ({
      ...buildComparisonPayload(current, { now, rewardAccounting, errors: ['Source acquisition is in progress; displaying verified checkpoints.'] }),
      asOf, stale: true, acquisitionInProgress: true
    });
    const publish = async (payload, publication = {}) => {
      if (hasComparisonData(payload)) await publishReadModel(COMPARISON_MODEL_KEY, payload, {
        client, ttlMs: COMPARISON_REFRESH_MS * 2, sourceUpdatedAt: `${nextDay(payload.throughDay)}T00:00:00Z`, ...publication });
    };
    if (options.rebuildOnly) {
      // Methodology releases can republish saved history without refetching or
      // modifying raw observations. Preserve source warnings and observation age.
      const previous = await getReadModel(COMPARISON_MODEL_KEY, { client });
      const payload = { ...buildComparisonPayload(cache, { now, rewardAccounting,
        errors: previous?.payload?.errors || ['Rebuilt from saved observations; source refresh is pending.'] }),
        asOf: cached?.observedAt, acquisitionInProgress: false };
      if (!hasComparisonData(payload) || !payload.asOf) throw new Error('Saved comparison has no aligned observations to rebuild');
      payload.stale ||= Boolean(previous?.stale || previous?.payload?.stale);
      await publish(payload, { generatedAt: payload.asOf });
      return { months: payload.months.length, throughDay: payload.throughDay, rebuilt: true };
    }
    // A previous process can have saved months of history before being killed.
    // Expose that durable work before making any new provider requests, without
    // representing recovery as a successfully completed source refresh.
    await publish(checkpointPayload(cache, cached?.observedAt || new Date(now).toISOString()));
    const result = await (options.collector || collectComparison)({ cache, now, rewardAccounting,
      sharedThorchainEarnings,
      maxRunMs: options.maxRunMs, clock: options.clock,
      request: comparisonRequest(client),
      log: (message) => console.log(JSON.stringify({ type: 'protocol_fee_comparison', message })),
      save: async (current, payload) => {
        await saveAcquisition(client, { namespace: COMPARISON_MODEL_KEY, identity: 'collector',
          payload: current, source: 'midgard+llama+fastnear+chainflip-archive',
          observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + COMPARISON_REFRESH_MS).toISOString() });
        await publish(payload || checkpointPayload(current));
      } });
    await publish(result.payload);
    // A bounded, resumable run is not a provider outage. Actual source errors
    // retain the existing failed-job signal, after publishing useful progress.
    const sourceErrors = result.sourceErrors ?? result.payload.errors;
    if (sourceErrors.length) throw new Error(sourceErrors.join('; '));
    if (!hasComparisonData(result.payload)) throw new Error('Comparison has no aligned observations yet');
    return { months: result.payload.months.length, throughDay: result.payload.throughDay, deferred: Boolean(result.deferred) };
  });
}
