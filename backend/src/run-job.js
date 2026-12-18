import { closePool } from './db/pool.js';
import { runProtocolFeeComparison } from './jobs/protocol-fee-comparison.js';
import { createJobCompletionLog, createJobFailureLog } from './lib/job-log.js';
import { runAffiliatesBackfill, runAffiliatesScheduler } from './jobs/affiliates.js';
import { runAnalyticsReadModels } from './jobs/analytics-read-models.js';
import { runAppLayerLiveStateScheduler } from './jobs/app-layer-live-state-scheduler.js';
import { runBondHistoryRefreshQueue } from './jobs/bond-history-refresh.js';
import { runBurnTrackerBackfill, runBurnTrackerScheduler } from './jobs/burn-tracker.js';
import { runNodeopScheduler } from './jobs/nodeop-scheduler.js';
import { runNodeVotesBackfill } from './jobs/node-votes-backfill.js';
import { runNodeVotesSummary } from './jobs/node-votes-summary.js';
import { runVoteKeyReferences } from './jobs/vote-key-references.js';
import { runPoolDislocationBackfill } from './jobs/pool-dislocation-backfill.js';
import { runPoolDislocationRepair } from './jobs/pool-dislocation-repair.js';
import { runPoolDislocationScheduler } from './jobs/pool-dislocation-scheduler.js';
import { runPoolAnalysisBackfill, runPoolAnalysisScheduler } from './jobs/pool-analysis.js';
import { runPolTrackerBackfill, runPolTrackerScheduler } from './jobs/pol-tracker.js';
import { runRapidSwapsMarketHistory } from './jobs/rapid-swaps-market-history.js';
import { runRapidSwapsScheduler } from './jobs/rapid-swaps-scheduler.js';
import { runRujiraBaseFeesScheduler } from './jobs/rujira-base-fees-scheduler.js';
import { runRujiraReservePaymentsScheduler } from './jobs/rujira-reserve-payments-scheduler.js';
import { runStatusDashboardScheduler } from './jobs/status-dashboard-scheduler.js';
import { runStatusLiveScheduler } from './jobs/status-live-scheduler.js';
import { runSupplyScheduler } from './jobs/supply.js';
import { runSystemIncomePolScheduler } from './jobs/system-income-pol.js';
import { runTcFeeDashBackfill } from './jobs/tc-fee-dash-backfill.js';
import { runTreasurySnapshot } from './jobs/treasury-snapshot.js';
import { runVisitorDataScheduler } from './jobs/visitor-data.js';
import { runWasmArbEconomicsFees } from './jobs/wasm-arb-economics-fees.js';
import { runWasmArbEconomicsOracle } from './jobs/wasm-arb-economics-oracle.js';
import { runWasmArbEconomicsScheduler } from './jobs/wasm-arb-economics-scheduler.js';
import { runThorNodeCoreSnapshot } from './shared/thornode-core-snapshot.js';

const jobName = process.argv[2] || '';
const startedAt = Date.now();

const runners = {
  'affiliates-backfill': runAffiliatesBackfill,
  'affiliates-scheduler': runAffiliatesScheduler,
  'protocol-fee-comparison': runProtocolFeeComparison,
  'analytics-read-models': runAnalyticsReadModels,
  'app-layer-live-state-scheduler': runAppLayerLiveStateScheduler,
  'bond-history-refresh': runBondHistoryRefreshQueue,
  'burn-tracker-backfill': runBurnTrackerBackfill,
  'burn-tracker-scheduler': runBurnTrackerScheduler,
  'nodeop-scheduler': runNodeopScheduler,
  'node-votes-backfill': runNodeVotesBackfill,
  'node-votes-summary': runNodeVotesSummary,
  'vote-key-references': runVoteKeyReferences,
  'pool-dislocation-backfill': runPoolDislocationBackfill,
  'pool-dislocation-repair': runPoolDislocationRepair,
  'pool-dislocation-scheduler': runPoolDislocationScheduler,
  'pool-analysis-backfill': runPoolAnalysisBackfill,
  'pool-analysis-scheduler': runPoolAnalysisScheduler,
  'pol-tracker-backfill': runPolTrackerBackfill,
  'pol-tracker-scheduler': runPolTrackerScheduler,
  'rapid-swaps-market-history': runRapidSwapsMarketHistory,
  'rapid-swaps-scheduler': runRapidSwapsScheduler,
  'rujira-base-fees-scheduler': runRujiraBaseFeesScheduler,
  'rujira-reserve-payments-scheduler': runRujiraReservePaymentsScheduler,
  'status-dashboard-scheduler': runStatusDashboardScheduler,
  'status-live-scheduler': runStatusLiveScheduler,
  'supply-scheduler': runSupplyScheduler,
  'system-income-pol-scheduler': runSystemIncomePolScheduler,
  'tc-fee-dash-backfill': runTcFeeDashBackfill,
  'thornode-core-snapshot': runThorNodeCoreSnapshot,
  'treasury-snapshot': runTreasurySnapshot,
  'visitor-data': runVisitorDataScheduler,
  'wasm-arb-economics-fees': runWasmArbEconomicsFees,
  'wasm-arb-economics-oracle': runWasmArbEconomicsOracle,
  'wasm-arb-economics-scheduler': runWasmArbEconomicsScheduler
};

if (!runners[jobName]) {
  console.error(`Unknown job: ${jobName}`);
  process.exit(1);
}

try {
  await runners[jobName]();
  console.log(createJobCompletionLog(jobName, Date.now() - startedAt));
  await closePool();
  process.exit(0);
} catch (error) {
  console.error(createJobFailureLog(jobName, error, Date.now() - startedAt));
  await closePool().catch(() => {});
  process.exit(1);
}
