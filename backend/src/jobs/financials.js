import { setTimeout as delay } from 'node:timers/promises';
import { FINANCIALS_RANGES, integerAmount } from '../../../shared/financials/model.js';
import { withAdvisoryLock } from '../db/lock.js';
import { requestFromProviders } from '../lib/provider-client.js';
import { createBackendProviderServices } from '../lib/provider-services.js';
import { config } from '../lib/config.js';
import { providerLifecycleHooks } from '../shared/provider-cooldown.js';
import { createFinancialsService, WS_LIVE_REFRESH_MS } from '../shared/financials-service.js';
import { createFinancialLiveBucketStore, fetchFinancialTotalBondAtHeight } from '../shared/financials-history.js';
import { loadTotalBondSeed } from '../shared/total-bond-seed.js';
import { FINANCIALS_MODEL_TTL_MS, financialsModelKey } from '../shared/financials-read-model.js';
import { createReadModelEtag, getReadModel, publishReadModel } from '../shared/read-models.js';
import { saveAcquisition } from '../shared/acquisition-cache.js';
import { readFinancialRewardAccountingDays, repairFinancialRewardBlocks } from '../shared/financials-reward-source.js';
import { repairFinancialReserveEmissions } from '../shared/financials-reserve-service.js';
import { hasThorchainProviderPair } from '../../../shared/thorchain-provider-pool.js';
import { refreshFinancialDayQueue, refreshFinancialLedgerSwapDays } from '../shared/financials-day-detail.js';
import { refreshFinancialChainFlowDays } from '../shared/financials-chain-flows.js';
import { reconcileStaleIncompleteSwaps, verifyFinancialSwapCandidates } from '../shared/financials-swap-candidates.js';
import { acquisitionMetrics } from '../lib/acquisition-metrics.js';
import { createFinancialsHourlyService, WS_HOURLY_REFRESH_MS } from '../shared/financials-hourly.js';
import { FINANCIALS_HOURLY_MODEL_KEY } from '../../../shared/financials/hourly.js';
import { createFinancialsRequestCache } from '../shared/financials-request-cache.js';
import { readFinancialsWsHourly, readFinancialsWsLiveDay } from '../shared/financials-ws-intraday.js';
import { notifyModelReady } from '../shared/live-events.js';

// Liquify's block-results archive currently starts on October 6. Begin at the
// next complete UTC day, including the full first REVSHARE day (October 7).
// Older days stay unavailable; a signed Midgard residual is not a fallback.
const REWARD_HISTORY_FROM = Date.parse('2026-10-07T00:00:00Z') / 1000;
const HEALTH_PHASE_OFFSET_MS = 25_000;
const HISTORY_PHASE_OFFSET_MS = 30_000;
const LIVE_BOND_CORE_MAX_AGE_MS = 15 * 60_000;
const ARCHIVE_FLOOR_TTL_MS = 6 * 60 * 60_000;
const ARCHIVE_FLOOR_RETRY_MS = 5 * 60_000;
const ARCHIVE_FLOOR_TIMEOUT_MS = 10_000;
export const FINANCIALS_DAILY_EARNINGS_NAMESPACE = 'financials-daily-earnings:v1';

/** Next wait until a wall-clock-aligned tick at `(k * intervalMs + phaseMs)`.
 * Aligning live/hourly polls to :00:25 / :05:25 avoids Midgard's 6-18s bucket
 * indexing lag right after 5-minute boundaries, preventing 30s retry doubles. */
export function nextPhaseAlignedDelayMs(intervalMs, phaseMs = 0, nowMs = Date.now()) {
  const step = Math.max(1, Math.trunc(Number(intervalMs) || 1));
  const phase = ((Math.trunc(Number(phaseMs) || 0) % step) + step) % step;
  const offset = (((nowMs - phase) % step) + step) % step;
  return offset === 0 ? step : step - offset;
}

/** Exact adjacent block-time boundary lookup from the durable block ledger,
 * replacing Midgard /actions?limit=1 height anchors for covered dates. */
export async function readFinancialClosingBlockFromLedger(client, { from, to } = {}) {
  if (typeof client?.query !== 'function' || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
  try {
    const { rows } = await client.query(
      `with before_row as (
         select height, extract(epoch from block_time)::double precision as ts
         from system_income_pol_blocks
         where block_time >= to_timestamp($1) and block_time < to_timestamp($2)
         order by height desc limit 1
       ), after_row as (
         select height
         from system_income_pol_blocks
         where block_time >= to_timestamp($2)
         order by height asc limit 1
       )
       select before_row.height::text as height, before_row.ts as ts
       from before_row, after_row
       where after_row.height = before_row.height + 1`,
      [from, to]
    );
    const row = rows[0];
    const height = Number(row?.height);
    const timestamp = Number(row?.ts);
    if (!Number.isSafeInteger(height) || height <= 0 || !Number.isFinite(timestamp)
      || timestamp < from || timestamp >= to) return null;
    return { height, timestamp, blockTimeVerified: true };
  } catch { return null; }
}

/** Provisional live active bond from the shared thornode-core:v1 read model
 * (refreshed every 5m), avoiding 287/day Midgard /actions?limit=1 + heavy RPC
 * Query/Nodes calls while closed days keep exact height-verified ABCI queries. */
export async function readFinancialLiveBondFromCore(client, { now = Date.now, maxAgeMs = LIVE_BOND_CORE_MAX_AGE_MS,
  readModel = getReadModel } = {}) {
  if (typeof client?.query !== 'function' && readModel === getReadModel) return null;
  try {
    const model = await readModel('thornode-core:v1', { client });
    const payload = model?.payload;
    if (!Array.isArray(payload?.nodes) || !payload.nodes.length) return null;
    const fetchedAtMs = Date.parse(payload?.field_meta?.nodes?.fetched_at || model?.generatedAt || '');
    const currentNow = typeof now === 'function' ? now() : Number(now);
    if (!Number.isFinite(fetchedAtMs) || currentNow - fetchedAtMs > maxAgeMs || fetchedAtMs > currentNow + 60_000) return null;
    let activeBond = 0n;
    let activeNodes = 0;
    for (const node of payload.nodes) {
      if (String(node?.status || '') !== 'Active') continue;
      const bond = integerAmount(node?.total_bond ?? node?.bond);
      if (bond === null) return null;
      activeBond += BigInt(bond);
      activeNodes++;
    }
    if (!activeNodes || activeBond <= 0n) return null;
    const height = Array.isArray(payload.lastblock)
      ? Number(payload.lastblock.find((item) => Number(item?.thorchain) > 0)?.thorchain) : NaN;
    return {
      activeBondE8: activeBond.toString(), activeNodes,
      height: Number.isSafeInteger(height) && height > 0 ? height : null,
      timestamp: Math.floor(fetchedAtMs / 1000), blockTimeVerified: false,
      source: 'thornode-core:nodes', fetchedAt: new Date(fetchedAtMs).toISOString()
    };
  } catch { return null; }
}

/** Probe earliest_block_time across every configured RPC endpoint and cache the
 * minimum retained timestamp for 6h so pre-archive bond days never burn Midgard
 * /v2/actions calls. Fails closed (returns null) if any RPC /status fails. */
export function createFinancialRpcArchiveFloorReader(client, {
  rpcUrls = config.rpcRestUrls,
  transport = requestFromProviders,
  now = Date.now,
  ttlMs = ARCHIVE_FLOOR_TTL_MS,
  retryMs = ARCHIVE_FLOOR_RETRY_MS,
  signal
} = {}) {
  const bases = [...new Set((Array.isArray(rpcUrls) ? rpcUrls : [rpcUrls])
    .map(base => String(base || '').replace(/\/+$/, '')).filter(Boolean))];
  let cached = null;
  let expiresAt = 0;
  let inflight = null;
  const hooks = providerLifecycleHooks({ client, scope: 'financials-archive' });
  return async () => {
    if (!bases.length || signal?.aborted) return null;
    const at = Number(now());
    if (at < expiresAt) return cached;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const statuses = await Promise.all(bases.map(base => transport({
          bases: [base],
          path: '/status',
          timeoutMs: ARCHIVE_FLOOR_TIMEOUT_MS,
          providerPool: false,
          request: { signal },
          headers: { Accept: 'application/json', 'x-client-id': 'BooneTools-Financials' },
          ...hooks
        })));
        let earliestMs = Infinity;
        let earliestHeight = null;
        for (const payload of statuses) {
          const sync = payload?.result?.sync_info;
          const timeMs = Date.parse(String(sync?.earliest_block_time || ''));
          const height = Number(sync?.earliest_block_height);
          if (payload?.result?.node_info?.network !== 'thorchain-1'
            || sync?.catching_up !== false
            || !Number.isFinite(timeMs) || timeMs <= 0
            || !Number.isSafeInteger(height) || height <= 0) {
            cached = null;
            expiresAt = Number(now()) + retryMs;
            return null;
          }
          if (timeMs < earliestMs) {
            earliestMs = timeMs;
            earliestHeight = height;
          }
        }
        if (!Number.isFinite(earliestMs) || earliestMs === Infinity) {
          cached = null;
          expiresAt = Number(now()) + retryMs;
          return null;
        }
        cached = { earliestBlockTimeMs: earliestMs, earliestBlockHeight: earliestHeight };
        expiresAt = Number(now()) + ttlMs;
        return cached;
      } catch {
        cached = null;
        expiresAt = Number(now()) + retryMs;
        return null;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
}

export function createFinancialsProviderRequest(client, { transport = requestFromProviders, midgardBases = config.midgardUrls,
  now = Date.now } = {}) {
  const request = createBackendProviderServices({ transport, services: { midgard: midgardBases } });
  const cachedRequest = createFinancialsRequestCache({ now, client, midgardBases });
  return (path, { service = 'midgard', lane = 'history', midgardBudgetClass, signal } = {}) => {
    if (!['midgard', 'rpc', 'thornode'].includes(service)) throw new Error('Financials provider is not allowlisted');
    return cachedRequest(path, { service, midgardBudgetClass, signal }, () => request(service, path, { timeoutMs: 60_000, request: { signal },
      // Preserve the existing 650ms start-rate limit separately on each RPC
      // provider, instead of serializing both behind the Midgard queue.
      providerMinIntervalMs: service === 'rpc' ? 650 : 0,
      ...(midgardBudgetClass ? { midgardBudgetClass } : {}),
      headers: { Accept: 'application/json', 'x-client-id': 'BooneTools-Financials' },
      ...providerLifecycleHooks({ client, scope: `financials-${lane}` })
    }));
  };
}

export async function publishFinancialsSnapshots(service, client, options = {}) {
  const published = options.published || new Map();
  const now = options.now?.() ?? Date.now();
  const results = [];
  let allPayload = null;
  let anyContentChanged = false;
  let allContentChanged = false;
  const allKey = financialsModelKey('all');
  for (const { id: range } of FINANCIALS_RANGES) {
    const payload = await service.getSnapshot(range);
    if (!payload.points.some((point) => point.volumeRune !== null || point.incomeRune !== null)) continue;
    const key = financialsModelKey(range);
    if (key === allKey) allPayload = payload;
    const etag = createReadModelEtag(payload);
    const previous = published.get(key);
    const contentChanged = previous?.etag !== etag;
    if (!contentChanged && now - previous.at < FINANCIALS_MODEL_TTL_MS / 2) continue;
    const intervalSeconds = payload.live?.mode === 'ws-live' ? null : 300;
    await (options.publish || publishReadModel)(key, payload, {
      client, schemaVersion: 1, ttlMs: FINANCIALS_MODEL_TTL_MS,
      generatedAt: new Date(now).toISOString(), sourceUpdatedAt: payload.live?.throughTime || payload.live?.through || payload.asOf,
      metadata: {
        collector: 'financials',
        mode: payload.live?.mode || 'midgard-5m',
        ...(intervalSeconds !== null ? { interval_seconds: intervalSeconds } : {}),
        ...(payload.model_revision ? { model_revision: payload.model_revision } : {})
      }
    });
    published.set(key, { etag, at: now });
    results.push(key);
    if (contentChanged) {
      anyContentChanged = true;
      if (key === allKey) allContentChanged = true;
    }
  }
  if ((allContentChanged || anyContentChanged)
    && (typeof options.notifyModelReady === 'function' || typeof client?.query === 'function')) {
    const notifyPayload = allPayload || (results.length ? await service.getSnapshot('all').catch(() => null) : null);
    const revision = notifyPayload?.model_revision
      || published.get(allKey)?.etag?.replaceAll('"', '')
      || published.get(results[0])?.etag?.replaceAll('"', '')
      || null;
    if (revision) {
      await (options.notifyModelReady || notifyModelReady)(client, {
        model: allKey,
        revision,
        height: notifyPayload?.live?.throughHeight ?? null,
        committedAt: new Date(now).toISOString(),
        meta: {
          mode: notifyPayload?.live?.mode || 'midgard-5m',
          ...(notifyPayload?.live?.emissionsAsOfHeight != null
            ? { emissionsAsOfHeight: notifyPayload.live.emissionsAsOfHeight } : {})
        }
      });
    }
  }
  if (typeof service.getCompletedEarnings === 'function' && (typeof options.saveEarnings === 'function' || typeof client?.query === 'function')) {
    const earningsPayload = await service.getCompletedEarnings();
    if (earningsPayload?.days && Object.keys(earningsPayload.days).length) {
      const etag = createReadModelEtag(earningsPayload);
      const previous = published.get(FINANCIALS_DAILY_EARNINGS_NAMESPACE);
      if (previous?.etag !== etag) {
        const persist = options.saveEarnings || ((payload) => saveAcquisition(client, {
          namespace: FINANCIALS_DAILY_EARNINGS_NAMESPACE, identity: 'completed', payload,
          source: 'liquify-midgard:history/earnings', observedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 24 * 60 * 60_000).toISOString()
        }));
        await persist(earningsPayload).catch(() => {});
        published.set(FINANCIALS_DAILY_EARNINGS_NAMESPACE, { etag, at: now });
      }
    }
  }
  return results;
}

export async function publishFinancialHourlySnapshot(service, client, options = {}) {
  const payload = await service.getSnapshot('30d');
  if (!payload.points.some(point => point.volumeRune !== null || point.incomeRune !== null)) return;
  const now = options.now?.() ?? Date.now(), etag = createReadModelEtag(payload);
  const previous = options.published?.get(FINANCIALS_HOURLY_MODEL_KEY);
  const contentChanged = previous?.etag !== etag;
  if (!contentChanged && now - previous.at < FINANCIALS_MODEL_TTL_MS / 2) return;
  await (options.publish || publishReadModel)(FINANCIALS_HOURLY_MODEL_KEY, payload, {
    client, schemaVersion: 1, ttlMs: FINANCIALS_MODEL_TTL_MS, generatedAt: new Date(now).toISOString(),
    sourceUpdatedAt: payload.live?.throughTime || payload.live?.through || payload.asOf,
    metadata: {
      collector: 'financials',
      interval_seconds: 3600,
      mode: payload.live?.mode || 'midgard-5m',
      ...(payload.model_revision ? { model_revision: payload.model_revision } : {})
    }
  });
  options.published?.set(FINANCIALS_HOURLY_MODEL_KEY, { etag, at: now });
  if (contentChanged && options.emitModelReady
    && (typeof options.notifyModelReady === 'function' || typeof client?.query === 'function')) {
    const revision = payload.model_revision || etag.replaceAll('"', '');
    await (options.notifyModelReady || notifyModelReady)(client, {
      model: financialsModelKey('all'),
      revision,
      height: payload.live?.throughHeight ?? null,
      committedAt: new Date(now).toISOString(),
      meta: {
        mode: payload.live?.mode || 'midgard-5m',
        bucket: 'hour'
      }
    });
  }
}

// Independent acquisition and publication loops keep the live read model
// moving while slow archive calls or first-run history fills are in flight.
export async function runFinancialsCollector(options = {}) {
  return (options.lockRunner || withAdvisoryLock)('boonetools:financials', async (client) => {
    const controller = new AbortController();
    const signal = controller.signal;
    const providerRequest = createFinancialsProviderRequest(client, { transport: options.providerTransport });
    const liveBuckets = createFinancialLiveBucketStore();
    const wsIntradayEnabled = options.wsIntraday ?? config.financialsWsIntradayEnabled;
    const wsSwapPricingEnabled = options.wsSwapPricing ?? config.financialsWsSwapPricingEnabled;
    const readArchiveFloor = options.readArchiveFloor
      || createFinancialRpcArchiveFloorReader(client, { transport: options.providerTransport, signal });
    const service = options.service || createFinancialsService({
      cacheDir: options.cacheDir || process.env.FINANCIALS_CACHE_DIR || '/var/lib/boonetools-financials',
      requestJson: providerRequest,
      liveBuckets,
      rpcConcurrency: config.thorchainProviderBalancingEnabled && hasThorchainProviderPair(config.rpcRestUrls) ? 6 : 3,
      readRewardAccounting: window => readFinancialRewardAccountingDays(client, window),
      readClosingBlock: window => readFinancialClosingBlockFromLedger(client, window),
      readLiveBond: () => readFinancialLiveBondFromCore(client),
      totalBondSeed: options.totalBondSeed ?? loadTotalBondSeed(),
      readTotalBondAtHeight: options.readTotalBondAtHeight
        ?? ((height) => fetchFinancialTotalBondAtHeight(height, {
          getJson: (path, opts) => providerRequest(path, { ...opts, lane: 'archive', signal })
        })),
      readLiveTotalBond: options.readLiveTotalBond
        ?? (() => fetchFinancialTotalBondAtHeight(null, {
          getJson: (path, opts) => providerRequest(path, { ...opts, lane: 'live', signal })
        })),
      readArchiveFloor,
      ...(wsIntradayEnabled ? { readWsLive: args => readFinancialsWsLiveDay(client, args) } : {})
    });
    const published = new Map();
    const hourly = options.hourlyService || (!options.service ? createFinancialsHourlyService({
      cacheDir: options.cacheDir || process.env.FINANCIALS_CACHE_DIR || '/var/lib/boonetools-financials',
      requestJson: providerRequest,
      liveBuckets,
      ...(wsIntradayEnabled ? { readWsHourly: args => readFinancialsWsHourly(client, args) } : {})
    }) : null);
    const log = options.log || ((message) => console.error(JSON.stringify({ type: 'financials', message })));
    const dayRequest = route => providerRequest(route,
      { lane: 'day-details', midgardBudgetClass: route === '/health' ? 'live' : 'bulk', signal });
    const verificationRequest = route => providerRequest(route,
      { lane: 'swap-verification', midgardBudgetClass: 'verification', signal });
    const thornodeRequest = route => providerRequest(route,
      { service: 'thornode', lane: 'swap-reconciliation', signal });
    const verifySwaps = options.verifySwapCandidates || (!options.service && verifyFinancialSwapCandidates);
    const reconcileSwaps = options.reconcileIncompleteSwaps || (!options.service && reconcileStaleIncompleteSwaps);
    const swapSelection = {};
    let lastReconcileCompleted = 0;
    let stopping;
    const stop = () => {
      controller.abort();
      stopping ||= Promise.all([service.stop(), hourly?.stop()]);
    };
    options.signal?.addEventListener('abort', stop, { once: true });
    if (options.signal?.aborted) stop();
    async function loop(interval, operation, { phaseMs = null } = {}) {
      while (!signal.aborted) {
        try { await operation(); } catch (error) { if (!signal.aborted) log(error.message); }
        const stepMs = typeof interval === 'function' ? interval() : interval;
        const resolvedPhase = typeof phaseMs === 'function' ? phaseMs() : phaseMs;
        const waitMs = resolvedPhase === null ? stepMs : nextPhaseAlignedDelayMs(stepMs, resolvedPhase);
        await delay(waitMs, undefined, { signal }).catch((error) => { if (error.name !== 'AbortError') throw error; });
      }
    }
    let publishInFlight = null;
    let publishQueued = false;
    async function publishNow() {
      if (signal.aborted) return;
      if (publishInFlight) {
        publishQueued = true;
        return publishInFlight;
      }
      publishInFlight = (async () => {
        do {
          publishQueued = false;
          if (signal.aborted) break;
          const dailyPublished = await publishFinancialsSnapshots(service, client, {
            published, publish: options.publish, notifyModelReady: options.notifyModelReady
          });
          if (hourly) {
            await publishFinancialHourlySnapshot(hourly, client, {
              published,
              publish: options.publish,
              notifyModelReady: options.notifyModelReady,
              emitModelReady: dailyPublished.length === 0
            });
          }
        } while (publishQueued && !signal.aborted);
      })().finally(() => {
        publishInFlight = null;
      });
      return publishInFlight;
    }
    try {
      await Promise.all([
        (async () => {
          if (!signal.aborted) await service.refreshHistory('30d');
          await loop(5 * 60_000, () => service.refreshHistory('all'), { phaseMs: HISTORY_PHASE_OFFSET_MS });
        })(),
        loop(
          () => (wsIntradayEnabled && service.getLiveMode?.() === 'ws-live' ? WS_LIVE_REFRESH_MS : 30_000),
          async () => {
            await service.refreshLive();
            await service.refreshRewardAccounting?.();
            if (wsIntradayEnabled && service.getLiveMode?.() === 'ws-live') await publishNow();
          },
          { phaseMs: () => (wsIntradayEnabled && service.getLiveMode?.() === 'ws-live' ? null : HEALTH_PHASE_OFFSET_MS) }
        ),
        ...(hourly ? [loop(
          () => (wsIntradayEnabled && hourly.getLiveMode?.() === 'ws-live' ? WS_HOURLY_REFRESH_MS : 60_000),
          async () => {
            await hourly.refresh();
            if (wsIntradayEnabled && hourly.getLiveMode?.() === 'ws-live') await publishNow();
          },
          { phaseMs: () => (wsIntradayEnabled && hourly.getLiveMode?.() === 'ws-live' ? null : HEALTH_PHASE_OFFSET_MS) }
        )] : []),
        ...(options.service && !options.refreshDayDetails ? [] : [loop(5000, () =>
          (options.refreshDayDetails || refreshFinancialDayQueue)(client, { signal,
            getJson: dayRequest }))]),
        // Store each local day's chain flows once it closes so reads never
        // rescan a finished day. Provider-free and bounded per tick.
        ...(options.service && !options.refreshChainFlowDays ? [] : [loop(60_000, () =>
          (options.refreshChainFlowDays || refreshFinancialChainFlowDays)(client, { signal }))]),
        // Store per-UTC-day top ledger swaps so weekly/monthly drill-downs
        // compose without rescanning raw swap candidates. Provider-free.
        ...(options.service && !options.refreshLedgerSwapDays ? [] : [loop(60_000, () =>
          (options.refreshLedgerSwapDays || refreshFinancialLedgerSwapDays)(client, {
            signal, wsSwapPricing: wsSwapPricingEnabled
          }))]),
        // Saved transaction checks use a separate cooldown lane and the live
        // allowance, while retaining shared total caps and provider pacing.
        ...(!verifySwaps ? [] : [loop(30_000, () =>
          verifySwaps(client, { signal, getJson: verificationRequest, maxRequests: 5, poolScopes: true,
            selection: swapSelection, wsSwapPricing: wsSwapPricingEnabled }))]),
        // Reconcile historical or missed closed streaming/limit swaps against
        // THORNode (independent of Midgard budget), draining quickly while work
        // remains and idling at 5m once caught up.
        ...(!reconcileSwaps ? [] : [loop(
          () => (lastReconcileCompleted > 0 ? 10_000 : 5 * 60_000),
          async () => {
            const result = await reconcileSwaps(client, { signal, getThornodeJson: thornodeRequest, maxChecks: 20 });
            lastReconcileCompleted = Number(result?.completed) || 0;
            if (lastReconcileCompleted > 0) {
              log(`Swap reconciliation: completed ${lastReconcileCompleted} closed streaming/limit swaps across ${result.invalidatedDays?.length || 0} day(s)`);
            }
          }
        )]),
        loop(60_000, () => {
          const acquisition = acquisitionMetrics({ reset: true });
          if (acquisition) log({ type: 'acquisition_metrics', window_seconds: 60, acquisition });
        }),
        // Steady-state capture is provider-free. A separate bounded lane
        // repairs startup history and websocket gaps without blocking live
        // publication or sharing the historical-bond acquisition lane.
        ...(options.service && !options.repairRewards ? [] : [loop(5000, async () => {
          const result = await (options.repairRewards || repairFinancialRewardBlocks)(client, {
            signal, from: REWARD_HISTORY_FROM, limit: 2000, budgetMs: 20_000
          });
          if (result.repaired) log(`Reward archive: captured ${result.repaired} blocks (${result.reserveObserved ?? 0} Reserve observations)`);
          await service.refreshRewardAccounting?.();
        })]),
        ...(options.service && !options.repairEmissions ? [] : [loop(5000, async () => {
          const result = await (options.repairEmissions || repairFinancialReserveEmissions)(client, {
            signal, from: REWARD_HISTORY_FROM, limit: 5000,
            getJson: (path, options) => providerRequest(path, { ...options, lane: 'reserve-emissions' })
          });
          if (result.reconstructed) log(`Reserve emissions: verified ${result.reconstructed} blocks`);
          if (result.deferred) log(`Reserve emissions: deferred ${result.deferred} blocks: ${result.errors.join('; ')}`);
          if (result.checksumMismatches && wsIntradayEnabled) {
            await service.refreshLive?.({ forceWs: true });
          }
          await service.refreshRewardAccounting?.();
        })]),
        loop(5000, () => publishNow())
      ]);
    } finally {
      stop();
      options.signal?.removeEventListener('abort', stop);
      await stopping;
    }
  });
}
