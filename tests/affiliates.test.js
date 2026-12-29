import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  AFFILIATE_BRANDS,
  resolveAffiliateBrandMeta,
  resolveAffiliateCodeMeta,
  splitAffiliateRoute
} from '../shared/affiliates/catalog.js';
import {
  buildAffiliateDailySeriesPayload,
  buildAffiliatesReadModelPayload,
  tcFeesUsdFromRuneBase
} from '../shared/affiliates/model.js';
import {
  fetchMidgardAffiliateSwapsInWindow,
  parseMidgardAffiliateSwapAction,
  rankTopAffiliateSwaps,
  resolveAffiliateSwapWindow
} from '../shared/affiliates/swaps.js';
import {
  AFFILIATES_COLUMNS,
  affiliateTableLayout,
  buildMarketOverviewView,
  computeTcFeesSummary,
  filterAffiliateRows,
  formatAffBps,
  formatAffUsd,
  normalizeAffiliateSeries,
  normalizeAffiliatesSummary,
  selectAffiliatePeriodRows,
  sortAffiliateRows
} from '../src/lib/affiliates/model.js';
import {
  buildAffiliateHistoryOption,
  buildMarketCumulativeOption,
  buildMarketStackedOption
} from '../src/lib/affiliates/charts.js';

test('catalog splits composite routes, groups multi-code brands, and formats unknown addresses', () => {
  assert.deepEqual(splitAffiliateRoute(' -_/T1 / t1 '), ['-_', 't1']);
  assert.deepEqual(splitAffiliateRoute(''), []);

  const t1 = resolveAffiliateCodeMeta('t1');
  const ti = resolveAffiliateCodeMeta('ti');
  assert.equal(t1.brandId, 'trust-wallet');
  assert.equal(ti.brandId, 'trust-wallet');
  assert.equal(t1.name, 'Trust Wallet');
  assert.ok(resolveAffiliateBrandMeta('trust-wallet').codes.includes('t1'));

  const sto = resolveAffiliateCodeMeta('sto');
  assert.equal(sto.brandId, 'thorchain-org');
  assert.equal(sto.name, 'swap.THORChain.org');
  assert.equal(sto.logo, '/assets/services/thorchain.svg');

  // Vultisig owns only v0/va/vi; independent codes like v7 and v stay standalone.
  for (const code of ['v0', 'va', 'vi']) {
    assert.equal(resolveAffiliateCodeMeta(code).brandId, 'vultisig');
  }
  assert.equal(resolveAffiliateCodeMeta('v7').brandId, 'v7');
  assert.equal(resolveAffiliateCodeMeta('v7').known, false);
  assert.equal(resolveAffiliateCodeMeta('v').brandId, 'v');
  assert.equal(resolveAffiliateCodeMeta('v').known, false);

  const raw = resolveAffiliateCodeMeta('thor1upuw8abcd1234567890kyzarc');
  assert.equal(raw.known, false);
  assert.match(raw.name, /^thor1upuw…zarc$/);

  for (const brand of AFFILIATE_BRANDS) {
    assert.ok(brand.logo, `${brand.id} should have a local logo`);
    assert.ok(existsSync(new URL(`../public${brand.logo}`, import.meta.url)), `missing logo asset for ${brand.id}: ${brand.logo}`);
  }
});

test('tcFeesUsdFromRuneBase values historical TC fees using historical daily RUNE price instead of spot fallback', () => {
  // 100 RUNE (100e8 base) when RUNE was $0.75 = $75.00, even if Midgard spot earningsUSD says $47.50 (4750 cents).
  const usd = tcFeesUsdFromRuneBase(100e8, 0.75, 4750);
  assert.equal(usd, 75);
  // Falls back to earningsUSD cents only when daily RUNE price is unavailable.
  assert.equal(tcFeesUsdFromRuneBase(100e8, null, 4750), 47.5);
});

test('read model deduplicates composite routes in network totals & stacked overview while crediting per-brand rows and zero-bps affiliates', () => {
  const swapDays = [
    { day: '2026-12-08', total_volume_usd: 1_000_000, total_liquidity_fees_usd: 2_000, total_swaps: 100, rune_price_usd: 0.8 },
    { day: '2026-12-09', total_volume_usd: 2_000_000, total_liquidity_fees_usd: 4_000, total_swaps: 200, rune_price_usd: 0.5 }
  ];

  const routeRows = [
    // Unaffiliated traffic must be excluded from affiliated totals.
    { day: '2026-12-08', route_key: '', swap_count: 50, volume_usd_e2: 40_000_000, tc_fees_rune_e8: 1000e8, tc_fees_usd_e2: 50000, rune_price_usd: 0.8 },
    // Composite route -_/t1 (SwapKit + Trust Wallet): $300k volume, 600 RUNE TC fees ($480 at $0.80/RUNE).
    { day: '2026-12-08', route_key: '-_/t1', swap_count: 30, volume_usd_e2: 30_000_000, tc_fees_rune_e8: 600e8, tc_fees_usd_e2: 30000, rune_price_usd: 0.8 },
    // Zero-fee affiliate sto (THORChain.org): $200k volume, 400 RUNE TC fees ($320 at $0.80/RUNE), 0 affiliate fees.
    { day: '2026-12-08', route_key: 'sto', swap_count: 20, volume_usd_e2: 20_000_000, tc_fees_rune_e8: 400e8, tc_fees_usd_e2: 20000, rune_price_usd: 0.8 },
    // Day 2: THORWallet solo $500k volume, 1000 RUNE TC fees ($500 at $0.50/RUNE).
    { day: '2026-12-09', route_key: 'w1', swap_count: 40, volume_usd_e2: 50_000_000, tc_fees_rune_e8: 1000e8, tc_fees_usd_e2: 50000, rune_price_usd: 0.5 }
  ];

  const feeRows = [
    // SwapKit and Trust Wallet each record their own affiliate fee earned on the composite route.
    { day: '2026-12-08', thorname: '-_', fee_swaps: 30, affiliate_fees_rune_e8: 375e8, affiliate_fees_usd_e2: 30_000 },
    { day: '2026-12-08', thorname: 't1', fee_swaps: 30, affiliate_fees_rune_e8: 1125e8, affiliate_fees_usd_e2: 90_000 },
    // THORWallet fee on day 2.
    { day: '2026-12-09', thorname: 'w1', fee_swaps: 40, affiliate_fees_rune_e8: 2500e8, affiliate_fees_usd_e2: 125_000 }
  ];

  const raw = buildAffiliatesReadModelPayload({
    routeRows,
    feeRows,
    swapDays,
    asOf: '2026-12-09T12:00:00Z'
  });

  // 7d summary spans both days: affiliated volume = $300k + $200k + $500k = $1,000,000 (NOT $1,300,000!).
  const s7 = raw.period_summaries['7d'];
  assert.equal(s7.affiliated_volume_usd, 1_000_000);
  assert.equal(s7.total_network_volume_usd, 3_000_000);
  assert.equal(s7.affiliated_volume_share_percent, 33.33);
  assert.equal(s7.affiliated_swaps, 90);
  // Historical TC fees: $480 + $320 + $500 = $1,300.
  assert.equal(s7.affiliated_tc_fees_usd, 1300);
  // Affiliate fees: $300 + $900 + $1,250 = $2,450.
  assert.equal(s7.affiliated_fees_usd, 2450);

  // Also verify Postgres/Midgard snake_case e2/e8 network columns compute exact share.
  const rawDb = buildAffiliatesReadModelPayload({
    routeRows: [
      { day: '2026-12-08', route_key: 'sto', swap_count: 20, volume_usd_e2: 20_000_000, tc_fees_rune_e8: 400e8, rune_price_usd: 0.8 }
    ],
    feeRows: [],
    swapDays: [
      { day: '2026-12-08', total_volume_usd_e2: '100000000', total_fees_rune_e8: '200000000000', total_swaps: 100, rune_price_usd: 0.8 }
    ],
    asOf: '2026-12-08T12:00:00Z'
  });
  assert.equal(rawDb.period_summaries['24h'].total_network_volume_usd, 1_000_000);
  assert.equal(rawDb.period_summaries['24h'].affiliated_volume_share_percent, 20);

  // Per-brand rows credit BOTH SwapKit and Trust Wallet on -_/t1 for volume & TC fees,
  // while strictly crediting each brand's own earned affiliate fees.
  const byId = new Map(raw.brands.map((b) => [b.id, b]));
  assert.equal(byId.get('trust-wallet').period_metrics['7d'].volume_usd, 300_000);
  assert.equal(byId.get('trust-wallet').period_metrics['7d'].tc_fees_usd, 480);
  assert.equal(byId.get('trust-wallet').period_metrics['7d'].affiliate_fees_usd, 900);
  assert.equal(byId.get('swapkit').period_metrics['7d'].volume_usd, 300_000);
  assert.equal(byId.get('swapkit').period_metrics['7d'].affiliate_fees_usd, 300);

  // Zero-fee affiliate (THORChain.org / sto) is preserved with $0 affiliate fees and real TC fees.
  assert.equal(byId.get('thorchain-org').period_metrics['7d'].volume_usd, 200_000);
  assert.equal(byId.get('thorchain-org').period_metrics['7d'].tc_fees_usd, 320);
  assert.equal(byId.get('thorchain-org').period_metrics['7d'].affiliate_fees_usd, 0);

  // Overview stacked day 1 attributes -_/t1 to Trust Wallet (non-SwapKit frontend),
  // so stacked volume sums to exact $500k without double-counting.
  const day1 = raw.overview.daily.find((d) => d.day === '2026-12-08');
  assert.equal(day1.total_volume_usd, 500_000);
  assert.equal(day1.by_brand_volume_usd['trust-wallet'], 300_000);
  assert.equal(day1.by_brand_volume_usd['thorchain-org'], 200_000);
  assert.equal(day1.by_brand_volume_usd.swapkit || 0, 0);
});

test('daily series builder produces contiguous days, historical TC fees, and cumulative trajectories', () => {
  const series = buildAffiliateDailySeriesPayload({
    affiliateId: 'trust-wallet',
    viewMode: 'brand',
    codes: ['t1', 'ti'],
    routeRows: [
      { day: '2026-12-07', route_key: '-_/t1', swap_count: 10, volume_usd_e2: 10_000_000, tc_fees_rune_e8: 200e8, rune_price_usd: 1.0 },
      { day: '2026-12-09', route_key: 'ti', swap_count: 20, volume_usd_e2: 20_000_000, tc_fees_rune_e8: 400e8, rune_price_usd: 0.5 }
    ],
    feeRows: [
      { day: '2026-12-07', thorname: 't1', fee_swaps: 10, affiliate_fees_rune_e8: 500e8, affiliate_fees_usd_e2: 50_000 },
      { day: '2026-12-09', thorname: 'ti', fee_swaps: 20, affiliate_fees_rune_e8: 1000e8, affiliate_fees_usd_e2: 50_000 }
    ],
    swapDays: [
      { day: '2026-12-07', rune_price_usd: 1.0 },
      { day: '2026-12-08', rune_price_usd: 0.75 },
      { day: '2026-12-09', rune_price_usd: 0.5 }
    ],
    range: 'all',
    asOf: '2026-12-09T12:00:00Z'
  });

  assert.equal(series.points.length, 3);
  assert.deepEqual(series.points.map((p) => p.day), ['2026-12-07', '2026-12-08', '2026-12-09']);
  assert.equal(series.points[0].tc_fees_usd, 200);
  assert.equal(series.points[1].volume_usd, 0);
  assert.equal(series.points[2].tc_fees_usd, 200);
  assert.equal(series.points[2].cumulative_volume_usd, 300_000);
  assert.equal(series.points[2].cumulative_tc_fees_usd, 400);
  assert.equal(series.points[2].cumulative_affiliate_fees_usd, 1000);

  const series30 = buildAffiliateDailySeriesPayload({
    affiliateId: 'trust-wallet',
    viewMode: 'brand',
    codes: ['t1', 'ti'],
    routeRows: [
      { day: '2026-12-07', route_key: '-_/t1', swap_count: 10, volume_usd_e2: 10_000_000, tc_fees_rune_e8: 200e8, rune_price_usd: 1.0 },
      { day: '2026-12-09', route_key: 'ti', swap_count: 20, volume_usd_e2: 20_000_000, tc_fees_rune_e8: 400e8, rune_price_usd: 0.5 }
    ],
    feeRows: [],
    swapDays: [{ day: '2026-12-09', rune_price_usd: 0.5 }],
    range: '30d',
    asOf: '2026-12-09T12:00:00Z'
  });
  assert.equal(series30.points.length, 30);
  assert.equal(series30.points.at(-1).day, '2026-12-09');
});

test('frontend model and chart builders normalize, sort, filter, and construct valid ECharts options', () => {
  const raw = buildAffiliatesReadModelPayload({
    swapDays: [
      { day: '2026-12-08', total_volume_usd: 1_000_000, total_liquidity_fees_usd: 2_000, total_swaps: 100, rune_price_usd: 1.0 },
      { day: '2026-12-09', total_volume_usd: 1_000_000, total_liquidity_fees_usd: 2_000, total_swaps: 100, rune_price_usd: 1.0 }
    ],
    routeRows: [
      { day: '2026-12-08', route_key: 'w1', swap_count: 10, volume_usd_e2: 50_000_000, tc_fees_rune_e8: 1000e8, rune_price_usd: 1.0 },
      { day: '2026-12-09', route_key: 't1', swap_count: 15, volume_usd_e2: 25_000_000, tc_fees_rune_e8: 500e8, rune_price_usd: 1.0 }
    ],
    feeRows: [
      { day: '2026-12-08', thorname: 'w1', fee_swaps: 10, affiliate_fees_rune_e8: 2500e8, affiliate_fees_usd_e2: 250_000 },
      { day: '2026-12-09', thorname: 't1', fee_swaps: 15, affiliate_fees_rune_e8: 1000e8, affiliate_fees_usd_e2: 100_000 }
    ],
    asOf: '2026-12-09T12:00:00Z'
  });

  const normalized = normalizeAffiliatesSummary(raw);
  const rows30 = selectAffiliatePeriodRows(normalized.brands, '30d');
  const sorted = sortAffiliateRows(filterAffiliateRows(rows30, { search: '' }), { column: 'volumeUsd', direction: 'desc' });
  assert.equal(sorted[0].id, 'thorwallet');
  assert.equal(sorted[1].id, 'trust-wallet');
  assert.equal(filterAffiliateRows(rows30, { search: 't1' }).length, 1);

  const overview = buildMarketOverviewView(normalized.overview, { metricId: 'affiliateFees', rangeId: '90d' });
  assert.equal(overview.grandTotal, 3500);
  assert.equal(overview.shareRanking[0].id, 'thorwallet');

  const stackedOption = buildMarketStackedOption(overview.dailyRows, {
    series: overview.series,
    unit: 'percent',
    metricLabel: 'AFF FEES'
  });
  assert.equal(stackedOption.yAxis[0].max, 100);
  assert.ok(stackedOption.series.length >= 2);

  const cumulativeOption = buildMarketCumulativeOption(overview.dailyRows, {
    series: overview.topCumulativeSeries,
    metricLabel: 'AFF FEES'
  });
  assert.equal(cumulativeOption.series.every((s) => s.type === 'line'), true);

  const seriesPayload = normalizeAffiliateSeries(buildAffiliateDailySeriesPayload({
    affiliateId: 'thorwallet',
    viewMode: 'brand',
    codes: ['w1'],
    routeRows: [{ day: '2026-12-08', route_key: 'w1', swap_count: 10, volume_usd_e2: 50_000_000, tc_fees_rune_e8: 1000e8, rune_price_usd: 1.0 }],
    feeRows: [{ day: '2026-12-08', thorname: 'w1', fee_swaps: 10, affiliate_fees_rune_e8: 2500e8, affiliate_fees_usd_e2: 250_000 }],
    swapDays: [{ day: '2026-12-08', rune_price_usd: 1.0 }],
    range: '90d',
    asOf: '2026-12-09T12:00:00Z'
  }));
  const historyOption = buildAffiliateHistoryOption(seriesPayload.points, { lineMetric: 'cumulativeAffiliateFees' });
  assert.equal(historyOption.series.length, 4);
  assert.equal(historyOption.series[0].id, 'volume');
  assert.equal(historyOption.series[0].barGap, '0%');
  assert.equal(historyOption.series[1].id, 'tcFees');
  assert.equal(historyOption.series[2].id, 'affiliateFees');
  assert.equal(historyOption.series[3].id, 'cumulative');

  // Hiding the middle bar omits its slot so adjacent bars on the same day stay flush,
  // while _spec keeps all series for the interactive legend.
  const hiddenMiddle = buildAffiliateHistoryOption(seriesPayload.points, { hidden: ['tcFees'] });
  assert.deepEqual(hiddenMiddle.series.map((s) => s.id), ['volume', 'affiliateFees']);
  assert.deepEqual(hiddenMiddle._spec.series.map((s) => s.id), ['volume', 'tcFees', 'affiliateFees']);
  assert.equal(formatAffUsd(1_250_000, { compact: true }), '$1.25M');
  assert.equal(formatAffBps(50), '50 bps');

  // Frontend normalization backfills missing logos and newly mapped single codes from the shared catalog
  // and preserves live WS revision/height metadata.
  const enriched = normalizeAffiliatesSummary({
    model_revision: 'aff:h29050005:deadbeef',
    live: {
      active: true,
      source: 'thorchain-block-swaps',
      day: '2026-12-09',
      through_height: 29050005,
      through_time: '2026-12-09T12:00:05Z',
      blocks_covered: 10005
    },
    brands: [
      { id: 'gem-wallet', name: 'Gem Wallet', logo: '', known: true, codes: ['g1'], period_metrics: {} },
      { id: 'kns', name: 'kns', logo: '', known: false, codes: ['kns'], period_metrics: {} },
      { id: 'thorchain-org', name: 'swap.THORChain.org', logo: '/assets/coins/RUNE-ICON.svg', known: true, codes: ['sto'], period_metrics: {} }
    ],
    codes: []
  });
  assert.equal(enriched.brands[0].logo, '/assets/services/gemwallet.png');
  assert.equal(enriched.brands[1].name, 'Keystone');
  assert.equal(enriched.brands[1].logo, '/assets/services/keystone.png');
  assert.equal(enriched.brands[1].known, true);
  assert.equal(enriched.brands[2].logo, '/assets/services/thorchain.svg');
  assert.equal(enriched.modelRevision, 'aff:h29050005:deadbeef');
  assert.equal(enriched.live.active, true);
  assert.equal(enriched.live.throughHeight, 29050005);

  // Exclude-STO helper subtracts swap.THORChain.org TC fees (USD & RUNE) and excludes its volume from AVG bps.
  const tcAll = computeTcFeesSummary(
    { affiliatedVolumeUsd: 500_000, affiliatedTcFeesUsd: 1_000, affiliatedTcFeesRune: 2_000, avgTcFeePercent: 0.2, avgTcFeeBps: 20 },
    [{ id: 'thorchain-org', codes: ['sto'], periodMetrics: { '30d': { volumeUsd: 300_000, tcFeesUsd: 540, tcFeesRune: 1_080 } } }],
    '30d',
    { excludeSto: false }
  );
  assert.equal(tcAll.tcFeesUsd, 1_000);
  assert.equal(tcAll.avgTcFeeBps, 20);

  const tcExSto = computeTcFeesSummary(
    { affiliatedVolumeUsd: 500_000, affiliatedTcFeesUsd: 1_000, affiliatedTcFeesRune: 2_000, avgTcFeePercent: 0.2, avgTcFeeBps: 20 },
    [{ id: 'thorchain-org', codes: ['sto'], periodMetrics: { '30d': { volumeUsd: 300_000, tcFeesUsd: 540, tcFeesRune: 1_080 } } }],
    '30d',
    { excludeSto: true }
  );
  assert.equal(tcExSto.tcFeesUsd, 460);
  assert.equal(tcExSto.tcFeesRune, 920);
  assert.equal(tcExSto.avgTcFeePercent, 0.23);
  assert.equal(tcExSto.avgTcFeeBps, 23);
});

test('affiliate bucket swap windowing, Midgard action parser, and top-10 TC fee ranker handle D/W/M buckets', async () => {
  const now = Date.parse('2026-12-10T18:00:00Z');
  const dayWin = resolveAffiliateSwapWindow('day', '2026-12-03', now);
  assert.equal(dayWin.start, '2026-12-03');
  assert.equal(dayWin.endDay, '2026-12-03');
  assert.equal(dayWin.partial, false);

  const weekWin = resolveAffiliateSwapWindow('week', '2026-12-10', now);
  assert.equal(weekWin.start, '2026-12-07');
  assert.equal(weekWin.endDay, '2026-12-13');
  assert.equal(weekWin.partial, true);

  const monthWin = resolveAffiliateSwapWindow('month', '2026-12-03', now);
  assert.equal(monthWin.start, '2026-12');
  assert.equal(monthWin.endDay, '2026-12-31');
  assert.equal(monthWin.partial, true);

  assert.throws(() => resolveAffiliateSwapWindow('hour', '2026-12-10', now), /day, week, or month/i);

  const runePriceByDay = new Map([['2026-12-03', 0.55]]);
  const parsed = parseMidgardAffiliateSwapAction({
    type: 'swap',
    status: 'success',
    date: String(BigInt(Date.parse('2026-12-03T12:00:00Z')) * 1_000_000n),
    in: [{ txID: 'abc123', coins: [{ asset: 'BTC.BTC', amount: '100000000' }] }],
    out: [
      { affiliate: true, coins: [{ asset: 'THOR.RUNE', amount: '50000000000' }] },
      { coins: [{ asset: 'ETH.USDC-0XA0B8', amount: '5900000000000' }] }
    ],
    metadata: {
      swap: {
        affiliateAddress: '-_/t1',
        affiliateFee: '50',
        inPriceUSD: '60000',
        liquidityFee: '20000000000',
        isStreamingSwap: true
      }
    }
  }, { runePriceByDay, targetCodes: new Set(['t1']) });

  assert.equal(parsed.tx_id, 'ABC123');
  assert.equal(parsed.input_asset, 'BTC.BTC');
  assert.equal(parsed.output_asset, 'ETH.USDC-0XA0B8');
  assert.equal(parsed.volume_usd, 60000);
  assert.equal(parsed.tc_fee_rune, 200);
  assert.equal(parsed.tc_fee_usd, 110);
  assert.equal(parsed.affiliate_fee_rune, 500);
  assert.equal(parsed.affiliate_fee_usd, 275);
  assert.equal(parsed.affiliate_route, '-_/t1');
  assert.equal(parsed.streaming, true);

  const ranked = rankTopAffiliateSwaps([
    { tx_id: 'TX1', tc_fee_usd: 10, volume_usd: 1000 },
    { tx_id: 'TX2', tc_fee_usd: 500, volume_usd: 200000 },
    { tx_id: 'tx2', tc_fee_usd: 500, volume_usd: 200000, input_asset: 'BTC.BTC', output_asset: 'ETH.ETH' },
    { tx_id: 'TX3', tc_fee_usd: 150, volume_usd: 80000 }
  ], 2);
  assert.deepEqual(ranked.map((r) => r.tx_id), ['TX2', 'TX3']);
  assert.equal(ranked[0].input_asset, 'BTC.BTC');

  // Paginated scan stops cleanly at maxPages and reports partialScan.
  let callCount = 0;
  const scanned = await fetchMidgardAffiliateSwapsInWindow({
    fetchMidgard: async () => {
      callCount += 1;
      return {
        meta: { nextPageToken: `tok-${callCount}` },
        actions: Array.from({ length: 50 }, (_, idx) => ({
          type: 'swap',
          status: 'success',
          date: String(BigInt(Date.parse('2026-12-03T12:00:00Z') - (callCount * 50 + idx) * 1000) * 1_000_000n),
          in: [{ txID: `TX_${callCount}_${idx}`, coins: [{ asset: 'BTC.BTC', amount: '10000000' }] }],
          out: [{ coins: [{ asset: 'ETH.ETH', amount: '100000000' }] }],
          metadata: {
            swap: {
              affiliateAddress: 'v7',
              affiliateFee: '50',
              inPriceUSD: '60000',
              liquidityFee: String((callCount * 100 + idx) * 1e8),
              isStreamingSwap: false
            }
          }
        }))
      };
    },
    codes: ['v7'],
    fromSec: dayWin.from,
    toSec: dayWin.to,
    runePriceByDay,
    limit: 5,
    maxPages: 2
  });
  assert.equal(scanned.pages, 2);
  assert.equal(scanned.scannedSwaps, 100);
  assert.equal(scanned.complete, false);
  assert.equal(scanned.partialScan, true);
  assert.equal(scanned.swaps.length, 5);
  assert.equal(scanned.swaps[0].tx_id, 'TX_2_49');
});

test('affiliate comparisons prioritize revenue, preserve the sorted field and keep the remaining metrics in details', () => {
  const ids = (width, sort = 'volumeUsd') => affiliateTableLayout(width, sort).visible.map(column => column.id);
  assert.deepEqual(ids(280), ['name', 'volumeUsd', 'affiliateFeesUsd']);
  assert.deepEqual(ids(355), ['name', 'volumeUsd', 'tcFeesUsd', 'affiliateFeesUsd']);
  assert.deepEqual(ids(710), ['name', 'volumeUsd', 'swaps', 'avgSwapUsd', 'tcFeesUsd', 'affiliateFeesUsd']);
  assert.deepEqual(ids(355, 'tcFeePercent'), ['name', 'volumeUsd', 'tcFeePercent', 'affiliateFeesUsd']);
  for (const width of [280, 355, 500, 710, 960]) {
    for (const column of AFFILIATES_COLUMNS) {
      const { visible, details } = affiliateTableLayout(width, column.id);
      assert.ok(visible.includes(column));
      assert.equal(visible[0].id, 'name');
      assert.equal(visible.length + details.length, AFFILIATES_COLUMNS.length);
      assert.deepEqual(new Set([...visible, ...details]), new Set(AFFILIATES_COLUMNS));
      if (width > 900) assert.equal(details.length, 0);
    }
  }
});
