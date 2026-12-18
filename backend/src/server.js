import { realpathSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { config } from './lib/config.js';
import { acquisitionMetrics } from './lib/acquisition-metrics.js';
import { applyApiContract } from './lib/api-contract.js';
import {
  CORS_HEADERS,
  error,
  normalizeRoutePath,
  parseUrl,
  sendResponse
} from './lib/http.js';
import { createConcurrencyLimiter, createFixedWindowRateLimiter } from './lib/rate-limit.js';
import { createChainEventBroker } from './lib/chain-event-broker.js';
import { getEnabledLiveModels } from './shared/live-events.js';
import { closePool, createDedicatedPgClient, query } from './db/pool.js';
import { handleAppLayerBaseLayerEarnings } from './handlers/app-layer-base-layer-earnings.js';
import { handleAppLayerBaseFees } from './handlers/app-layer-base-fees.js';
import { handleAppLayerLiveState } from './handlers/app-layer-live-state.js';
import { handleAppLayerReservePayments } from './handlers/app-layer-reserve-payments.js';
import { handleBondHistory } from './handlers/bond-history.js';
import { handleBlockProduction } from './handlers/block-production.js';
import { handleBurnTracker } from './handlers/burn-tracker.js';
import { handleCurrencyRates } from './handlers/currency-rates.js';
import { handleDynamicFeeAffiliateVolume } from './handlers/dynamic-fee-affiliate-volume.js';
import { handleDynamicFeeStableSwaps } from './handlers/dynamic-fee-stable-swaps.js';
import { handleDynamicFeeTransactions } from './handlers/dynamic-fee-transactions.js';
import { handleDynamicFeeSnapshot, handleDynamicFeeHistory, handleVaultExplorerSnapshot } from './handlers/visitor-snapshots.js';
import { handleHealth } from './handlers/health.js';
import { handleFinancials } from './handlers/financials.js';
import { handleProtocolFeeComparison } from './handlers/protocol-fee-comparison.js';
import { handleNodeopLeaderboard } from './handlers/nodeop-leaderboard.js';
import { handleNodeopMeta } from './handlers/nodeop-meta.js';
import { handleNodeopPerformance } from './handlers/nodeop-performance.js';
import {
  handleNodeVoteDetails,
  handleNodeVoteNodeDetails,
  handleNodeVotes,
  handleNodeVotesSummary
} from './handlers/node-votes.js';
import { handleNetworkSnapshot } from './handlers/network-snapshot.js';
import { handleAffiliates, handleAffiliatesSeries, handleAffiliatesSwaps } from './handlers/affiliates.js';
import { handlePoolDislocation, handlePoolDislocationSeries } from './handlers/pool-dislocation.js';
import { handlePoolAnalysis, handlePoolAnalysisSeries, handlePoolAnalysisSwaps } from './handlers/pool-analysis.js';
import { handlePolTracker } from './handlers/pol-tracker.js';
import { handleRapidSwaps, handleRapidSwapsSummary } from './handlers/rapid-swaps.js';
import { handleRapidSwapsSwapHistory } from './handlers/rapid-swaps-swap-history.js';
import { handleStockPrices } from './handlers/stock-prices.js';
import { handleStuckTransactions } from './handlers/stuck-transactions.js';
import { handleStatusChurn } from './handlers/status-churn.js';
import { handleStatusDashboard } from './handlers/status-dashboard.js';
import { handleStatusInFlight } from './handlers/status-in-flight.js';
import { handleStatusLive } from './handlers/status-live.js';
import { handleSupply } from './handlers/supply.js';
import { handleSystemIncomePol } from './handlers/system-income-pol.js';
import { handleTcFeeDash } from './handlers/tc-fee-dash.js';
import { handleTreasurySnapshot } from './handlers/treasury-snapshot.js';
import { handleWasmArbEconomics } from './handlers/wasm-arb-economics.js';

function route(handler, cost = 1, maxConcurrent = 8) {
  return { auth: 'none', handler, cost, maxConcurrent };
}

function streamRoute(cost = 1, maxConcurrent = 100) {
  return { auth: 'none', stream: true, cost, maxConcurrent };
}

const routes = new Map([
  ['/', route(handleHealth, 0, 100)],
  ['/health', route(handleHealth, 0, 100)],
  ['/nodeop-performance', route(handleNodeopPerformance, 2, 4)],
  ['/nodeop-leaderboard', route(handleNodeopLeaderboard, 2, 4)],
  ['/nodeop-meta', route(handleNodeopMeta, 2, 4)],
  ['/node-votes', route(handleNodeVotes, 5, 3)],
  ['/node-votes-summary', route(handleNodeVotesSummary, 1, 64)],
  ['/node-votes/vote', route(handleNodeVoteDetails, 2, 6)],
  ['/node-votes/node', route(handleNodeVoteNodeDetails, 2, 6)],
  ['/status-churn', route(handleStatusChurn, 1, 64)],
  ['/status-dashboard', route(handleStatusDashboard, 1, 64)],
  ['/status-in-flight', route(handleStatusInFlight, 1, 64)],
  ['/status-live', route(handleStatusLive, 1, 64)],
  ['/network-snapshot', route(handleNetworkSnapshot, 1, 64)],
  ['/pool-dislocation', route(handlePoolDislocation, 1, 64)],
  ['/pool-dislocation-series', route(handlePoolDislocationSeries, 2, 16)],
  ['/pool-analysis', route(handlePoolAnalysis, 1, 64)],
  ['/pool-analysis-series', route(handlePoolAnalysisSeries, 2, 16)],
  ['/pool-analysis-swaps', route(handlePoolAnalysisSwaps, 2, 16)],
  ['/affiliates', route(handleAffiliates, 1, 64)],
  ['/affiliates-series', route(handleAffiliatesSeries, 2, 16)],
  ['/affiliates-swaps', route(handleAffiliatesSwaps, 2, 12)],
  ['/financials', route(handleFinancials, 1, 64)],
  ['/protocol-fee-comparison', route(handleProtocolFeeComparison, 1, 64)],
  ['/pol-tracker', route(handleSystemIncomePol, 1, 64)],
  ['/pol-tvl', route(handlePolTracker, 1, 64)],
  ['/burn-tracker', route(handleBurnTracker, 1, 64)],
  ['/supply', route(handleSupply, 1, 64)],
  ['/currency-rates', route(handleCurrencyRates, 1, 64)],
  ['/tc-fee-dash', route(handleTcFeeDash, 1, 64)],
  ['/rapid-swaps', route(handleRapidSwaps, 5, 3)],
  ['/rapid-swaps-summary', route(handleRapidSwapsSummary, 1, 64)],
  ['/rapid-swaps-swap-history', route(handleRapidSwapsSwapHistory, 1, 64)],
  ['/bond-history', route(handleBondHistory, 2, 16)],
  ['/block-production', route(handleBlockProduction, 1, 64)],
  ['/chain-events', streamRoute(1, config.sseMaxClients)],
  ['/dynamic-fee-affiliate-volume', route(handleDynamicFeeAffiliateVolume, 2, 16)],
  ['/dynamic-fee-stable-swaps', route(handleDynamicFeeStableSwaps, 2, 16)],
  ['/dynamic-fee-snapshot', route(handleDynamicFeeSnapshot, 1, 64)],
  ['/dynamic-fee-history', route(handleDynamicFeeHistory, 1, 32)],
  ['/vault-explorer-snapshot', route(handleVaultExplorerSnapshot, 1, 64)],
  ['/dynamic-fee-transactions', route(handleDynamicFeeTransactions, 5, 2)],
  ['/app-layer-base-layer-earnings', route(handleAppLayerBaseLayerEarnings, 1, 64)],
  ['/app-layer-base-fees', route(handleAppLayerBaseFees, 1, 64)],
  ['/app-layer-live-state', route(handleAppLayerLiveState, 1, 64)],
  ['/app-layer-reserve-payments', route(handleAppLayerReservePayments, 1, 64)],
  ['/stock-prices', route(handleStockPrices, 2, 4)],
  ['/stuck-transactions', route(handleStuckTransactions, 3, 3)],
  ['/treasury-snapshot', route(handleTreasurySnapshot, 1, 64)],
  ['/wasm-arb-economics', route(handleWasmArbEconomics, 1, 64)]
]);

export const SHUTDOWN_DEADLINE_MS = 4_000;

export function getServerRoutes() {
  return routes;
}

export function createShutdownController({
  server,
  chainEventBroker,
  closePool: closePoolFn = closePool,
  onClearTimers = () => {},
  deadlineMs = SHUTDOWN_DEADLINE_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  exit = (code) => process.exit(code),
  log = (message) => console.log(message),
  logError = (message) => console.error(message)
} = {}) {
  let shuttingDown = false;
  let exited = false;

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    onClearTimers();
    log(`Received ${signal}, shutting down backend...`);

    let hardDeadline = null;
    const finish = (code) => {
      if (exited) return;
      exited = true;
      if (hardDeadline != null) clearTimeoutFn(hardDeadline);
      exit(code);
    };

    hardDeadline = setTimeoutFn(() => {
      logError(`Forced exit after ${deadlineMs}ms shutdown deadline`);
      server?.closeAllConnections?.();
      finish(1);
    }, deadlineMs);
    hardDeadline?.unref?.();

    // M1: Stop accepting new connections and drain/end all SSE sockets before
    // awaiting best-effort DB UNLISTEN or pool closure.
    const serverClosed = new Promise((resolve) => {
      if (typeof server?.close === 'function') {
        server.close(() => resolve());
      } else {
        resolve();
      }
    });
    chainEventBroker?.drainClients?.();
    server?.closeIdleConnections?.();

    await Promise.allSettled([
      chainEventBroker?.stop?.(),
      serverClosed
    ]);
    await Promise.resolve().then(() => closePoolFn()).catch(() => {});
    finish(0);
  }

  return {
    isShuttingDown: () => shuttingDown,
    shutdown
  };
}

function isDirectMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectMain()) {
  const checkRateLimit = createFixedWindowRateLimiter();
  const acquireConcurrency = createConcurrencyLimiter();
  const chainEventBroker = createChainEventBroker({
    createClient: () => createDedicatedPgClient({ applicationName: 'boonetools-api-sse' }),
    query,
    liveHintsEnabled: config.liveModelHintsEnabled,
    enabledModels: getEnabledLiveModels(config),
    rapidSwapsLivePreviewEnabled: config.rapidSwapsLivePreviewEnabled,
    appLayerLiveWakeEnabled: config.appLayerLiveWakeEnabled,
    log: (message) => console.error(JSON.stringify({ type: 'chain_event_broker', message }))
  });

  let shutdownController = null;

  const server = http.createServer(async (request, response) => {
    const startedAt = performance.now();
    let pathname = '/';
    let rateLimitCost = 0;

    function respond(result) {
      const handlerDurationMs = performance.now() - startedAt;
      const timingValue = `app;dur=${handlerDurationMs.toFixed(1)}`;
      const timedResult = {
        ...result,
        headers: {
          ...result?.headers,
          'Server-Timing': result?.headers?.['Server-Timing']
            ? `${result.headers['Server-Timing']}, ${timingValue}`
            : timingValue
        }
      };
      const written = sendResponse(response, timedResult);
      console.log(JSON.stringify({
        type: 'http_request',
        method: request.method || '',
        path: pathname,
        status: written.status,
        duration_ms: Number((performance.now() - startedAt).toFixed(1)),
        response_bytes: written.bytes,
        rate_limit_cost: rateLimitCost,
        cache: timedResult.headers?.['X-Boone-Cache'] || null
      }));
      return written;
    }

    if (request.method === 'OPTIONS') {
      respond({ status: 204, headers: CORS_HEADERS });
      return;
    }

    const url = parseUrl(request);
    pathname = normalizeRoutePath(url.pathname);
    const route = routes.get(pathname);

    if (!route) {
      respond(error('Not found', 404));
      return;
    }

    if (request.method !== 'GET') {
      respond(error(`Method ${request.method} not allowed`, 405));
      return;
    }

    if (shutdownController?.isShuttingDown() || chainEventBroker.isDraining()) {
      respond(error('Server is shutting down; retry shortly', 503, {
        'Retry-After': '2',
        Connection: 'close'
      }));
      return;
    }

    if (pathname !== '/' && pathname !== '/health') {
      rateLimitCost = route.cost;
      const rateLimit = checkRateLimit(request, route.cost);
      if (!rateLimit.allowed) {
        respond(error('Rate limit exceeded', 429, {
          'Retry-After': String(rateLimit.retryAfterSeconds),
          'X-RateLimit-Limit': String(rateLimit.limit),
          'X-RateLimit-Remaining': String(rateLimit.remaining)
        }));
        return;
      }
    }

    const concurrency = acquireConcurrency(pathname, route.maxConcurrent);
    if (!concurrency.allowed) {
      respond(error('Endpoint is busy; retry shortly', 503, {
        'Retry-After': '1'
      }));
      return;
    }

    if (route.stream) {
      const streamStartedAt = performance.now();
      chainEventBroker.subscribe(request, response, {
        onClose: () => {
          concurrency.release();
          console.log(JSON.stringify({
            type: 'sse_disconnect',
            path: pathname,
            duration_ms: Number((performance.now() - streamStartedAt).toFixed(1))
          }));
        }
      });
      console.log(JSON.stringify({
        type: 'sse_connect',
        path: pathname,
        clients: chainEventBroker.getClientCount(),
        rate_limit_cost: rateLimitCost
      }));
      return;
    }

    try {
      const result = await route.handler(request, url);
      respond(applyApiContract(result, {
        request,
        url,
        route: pathname
      }));
    } catch (routeError) {
      console.error(JSON.stringify({
        type: 'http_error',
        path: pathname,
        message: routeError.message || 'Internal error'
      }));
      respond(error(routeError.message || 'Internal error', 500));
    } finally {
      concurrency.release();
    }
  });

  await query('select 1');
  await chainEventBroker.start();
  const acquisitionLogTimer = setInterval(() => {
    const acquisition = acquisitionMetrics({ reset: true });
    if (acquisition) console.log(JSON.stringify({ type: 'acquisition_metrics', window_seconds: 300, acquisition }));
  }, 300_000);
  acquisitionLogTimer.unref();

  shutdownController = createShutdownController({
    server,
    chainEventBroker,
    closePool,
    onClearTimers: () => clearInterval(acquisitionLogTimer)
  });

  server.listen(config.port, '127.0.0.1', () => {
    console.log(`BooneTools backend listening on 127.0.0.1:${config.port}`);
  });

  process.on('SIGINT', () => shutdownController.shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdownController.shutdown('SIGTERM'));
}
