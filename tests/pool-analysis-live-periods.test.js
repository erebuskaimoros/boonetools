import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregatePoolsByChain,
  combinePoolAnalysisSeries,
  filterPoolAnalysisRows,
  normalizePoolAnalysisSeries,
  normalizePoolAnalysisSummary,
  poolAnalysisColumns,
  poolAnalysisPeriodDescription,
  poolAnalysisWindowLabel,
  selectPoolAnalysisPeriod
} from '../src/lib/pool-analysis/model.js';

test('selected Pool Analysis periods retain exact bounds and stale/incomplete state', () => {
  const payload = { pools: [{ asset: 'BTC.BTC', period_metrics: {
    '24h': { window_start: '2026-09-04T12:03:00Z', window_end: '2026-09-05T12:03:00Z', stale: true, incomplete: false, usd_fee_estimate: true, volume_usd: 123 },
    '30d': { window_start: '2026-08-06T12:03:00Z', window_end: '2026-09-05T12:03:00Z', stale: false, incomplete: true, volume_usd: null }
  } }] };
  const dashboard = normalizePoolAnalysisSummary(payload);
  const day = selectPoolAnalysisPeriod(dashboard.pools[0], '24h');
  assert.equal(day.windowStart, '2026-09-04T12:03:00Z');
  assert.equal(day.windowEnd, '2026-09-05T12:03:00Z');
  assert.equal(day.periodStale, true);
  assert.equal(day.periodIncomplete, false);
  assert.equal(day.usdFeeEstimate, true);
  assert.equal(dashboard.pools[0].periodIncomplete, true);
});

test('period descriptions distinguish exact rolling windows from completed-day legacy data', () => {
  assert.equal(poolAnalysisPeriodDescription({ mode: 'rolling' }, '24h'), 'the preceding 24 hours');
  assert.equal(poolAnalysisPeriodDescription({ mode: 'rolling' }, '7d'), 'the preceding 7 days');
  assert.equal(poolAnalysisPeriodDescription({ mode: 'rolling' }, '30d'), 'the preceding 30 days');
  assert.equal(poolAnalysisPeriodDescription({}, '24h'), 'the latest completed UTC day');
  assert.equal(poolAnalysisPeriodDescription({ through_day: '2026-09-04' }, '30d'), '30 completed UTC days');
});

test('quarter-hour periods distinguish retained daily history from ready rolling windows', () => {
  const dashboard = normalizePoolAnalysisSummary({ period: { mode: 'bucketed' }, pools: [{ asset: 'BTC.BTC', period_metrics: {
    '24h': { window_mode: 'rolling', snapshot_ready: true, snapshot_resolution_seconds: 900 },
    '30d': { window_mode: 'completed-days', snapshot_ready: false, snapshot_resolution_seconds: 900 }
  } }] });
  assert.equal(selectPoolAnalysisPeriod(dashboard.pools[0], '24h').snapshotReady, true);
  assert.equal(dashboard.pools[0].windowMode, 'completed-days');
  assert.equal(dashboard.pools[0].snapshotReady, false);
  assert.equal(dashboard.pools[0].snapshotResolutionSeconds, 900);
  assert.equal(poolAnalysisWindowLabel(selectPoolAnalysisPeriod(dashboard.pools[0], '24h'), dashboard.period), 'ROLLING · 15M');
  assert.equal(poolAnalysisWindowLabel(dashboard.pools[0], dashboard.period), 'FALLBACK · COMPLETED DAYS');
  assert.match(poolAnalysisPeriodDescription(dashboard.period, '30d'), /15-minute history/);
  assert.match(poolAnalysisPeriodDescription(dashboard.period, '30d'), /30 completed UTC days/);

  const liveDashboard = normalizePoolAnalysisSummary({
    period: { mode: 'bucketed' },
    pools: [{
      asset: 'BTC.BTC',
      period_metrics: {
        '24h': { window_mode: 'rolling', snapshot_ready: true, live_overlay: true, snapshot_resolution_seconds: 900 }
      }
    }]
  });
  assert.equal(poolAnalysisWindowLabel(selectPoolAnalysisPeriod(liveDashboard.pools[0], '24h'), liveDashboard.period), 'LIVE ROLLING');
  assert.match(poolAnalysisPeriodDescription(liveDashboard.period, '24h', { liveActive: true }), /live rolling 24-hour window updated from finalized blocks/);
  assert.match(poolAnalysisPeriodDescription(liveDashboard.period, '30d', { liveActive: true }), /live rolling 30-day window updated from finalized blocks/);
});

test('aggregatePoolsByChain collapses member pools per chain with exact RUNE-weighted ratios and combines daily series', () => {
  const dashboard = normalizePoolAnalysisSummary({
    period: { mode: 'bucketed' },
    pools: [
      {
        asset: 'ETH.ETH', chain: 'ETH', symbol: 'ETH', status: 'Available',
        total_depth_usd: 6_000_000, balance_asset_e8: '200000000000', balance_rune_e8: '300000000000000',
        period_metrics: {
          '24h': {
            window_mode: 'rolling', snapshot_ready: true, live_overlay: true,
            window_start: '2026-12-09T13:00:00Z', window_end: '2026-12-10T13:00:00Z',
            volume_rune_e8: '600000000000000', volume_usd: 6_000_000,
            fees_rune_e8: '600000000000', fees_usd: 6_000,
            annualized_fees_rune: 2_190_000, annualized_fees_usd: 2_190_000
          }
        }
      },
      {
        asset: 'ETH.USDC-0XA0B8', chain: 'ETH', symbol: 'USDC', status: 'Available',
        total_depth_usd: 4_000_000, balance_asset_e8: '200000000000000', balance_rune_e8: '200000000000000',
        period_metrics: {
          '24h': {
            window_mode: 'rolling', snapshot_ready: true, live_overlay: true,
            window_start: '2026-12-09T13:00:00Z', window_end: '2026-12-10T13:00:00Z',
            volume_rune_e8: '400000000000000', volume_usd: 4_000_000,
            fees_rune_e8: '400000000000', fees_usd: 4_000,
            annualized_fees_rune: 1_460_000, annualized_fees_usd: 1_460_000
          }
        }
      },
      {
        asset: 'BTC.BTC', chain: 'BTC', symbol: 'BTC', status: 'Available',
        total_depth_usd: 20_000_000, balance_asset_e8: '20000000000', balance_rune_e8: '1000000000000000',
        period_metrics: {
          '24h': {
            window_mode: 'rolling', snapshot_ready: true, live_overlay: true,
            window_start: '2026-12-09T13:00:00Z', window_end: '2026-12-10T13:00:00Z',
            volume_rune_e8: '2000000000000000', volume_usd: 20_000_000,
            fees_rune_e8: '2000000000000', fees_usd: 20_000,
            annualized_fees_rune: 7_300_000, annualized_fees_usd: 7_300_000
          }
        }
      }
    ]
  });

  const periodPools = dashboard.pools.map((p) => selectPoolAnalysisPeriod(p, '24h'));
  const chains = aggregatePoolsByChain(periodPools, '24h');
  assert.equal(chains.length, 2);

  const eth = chains.find((c) => c.chain === 'ETH');
  assert.equal(eth.isChainGroup, true);
  assert.equal(eth.poolCount, 2);
  assert.deepEqual(eth.memberAssets, ['ETH.ETH', 'ETH.USDC-0XA0B8']);
  assert.equal(eth.depthUsd, 10_000_000);
  assert.equal(eth.balanceRuneBase, '500000000000000');
  assert.equal(eth.balanceAssetBase, null);
  assert.equal(eth.periodVolumeUsd, 10_000_000);
  assert.equal(eth.periodFeesUsd, 10_000);
  // 10M RUNE vol / (2 * 5M RUNE depth) = 100%
  assert.equal(eth.volumeDepthPercent, 100);
  // 10K RUNE fees / (2 * 5M RUNE depth) = 0.1%
  assert.equal(eth.feeDepthPercent, 0.1);
  // 10K RUNE fees / 10M RUNE vol = 0.1%
  assert.equal(eth.feeVolumePercent, 0.1);
  // 3.65M annualized fees / (2 * 5M RUNE depth) = 36.5%
  assert.equal(eth.annualizedFeeRatePercent, 36.5);
  assert.equal(eth.liveOverlay, true);

  // Single-pool chain preserves native asset balance alongside RUNE balance.
  const btc = chains.find((c) => c.chain === 'BTC');
  assert.equal(btc.poolCount, 1);
  assert.equal(btc.balanceAssetBase, '20000000000');
  assert.equal(btc.singleSymbol, 'BTC');

  // Filtering in chain mode matches member symbols (e.g. searching USDC matches ETH chain).
  assert.deepEqual(
    filterPoolAnalysisRows(chains, { search: 'usdc', status: 'all' }).map((r) => r.chain),
    ['ETH']
  );

  // Chain columns omit single-asset pricing columns while keeping Liquidity/Activity/Annualized.
  const chainColIds = poolAnalysisColumns('24h', 'chain').map((c) => c.id);
  assert.ok(!chainColIds.includes('priceUsd'));
  assert.ok(!chainColIds.includes('oraclePriceUsd'));
  assert.ok(chainColIds.includes('depthUsd') && chainColIds.includes('annualizedFeeRatePercent'));

  // Chain daily series combiner sums daily volume/fees/depth and carries cumulative totals across gaps.
  const s1 = normalizePoolAnalysisSeries({
    asset: 'ETH.ETH', range: '30d',
    points: [
      { day: '2026-12-08', volume_rune_e8: '100000000', volume_usd: 100, fees_rune_e8: '1000000', fees_usd: 1, cumulative_fees_rune_e8: '500000000', cumulative_fees_usd: 500, depth_usd: 6000 },
      { day: '2026-12-09', volume_rune_e8: '200000000', volume_usd: 200, fees_rune_e8: '2000000', fees_usd: 2, cumulative_fees_rune_e8: '502000000', cumulative_fees_usd: 502, depth_usd: 6100, partial: true }
    ]
  });
  const s2 = normalizePoolAnalysisSeries({
    asset: 'ETH.USDC-0XA0B8', range: '30d',
    points: [
      { day: '2026-12-08', volume_rune_e8: '50000000', volume_usd: 50, fees_rune_e8: '500000', fees_usd: 0.5, cumulative_fees_rune_e8: '200000000', cumulative_fees_usd: 200, depth_usd: 4000 }
    ]
  });
  const combined = combinePoolAnalysisSeries('ETH', [s1, s2], '30d');
  assert.equal(combined.asset, 'ETH');
  assert.equal(combined.points.length, 2);
  assert.equal(combined.points[0].volumeUsd, 150);
  assert.equal(combined.points[0].feesUsd, 1.5);
  assert.equal(combined.points[0].depthUsd, 10000);
  assert.equal(combined.points[0].cumulativeFeesUsd, 700);
  // Day 2 carries forward s2's 200 cumulative fees so chain cumulative stays monotonic (502 + 200 = 702).
  assert.equal(combined.points[1].volumeUsd, 200);
  assert.equal(combined.points[1].cumulativeFeesUsd, 702);
  assert.equal(combined.points[1].partial, true);
});
