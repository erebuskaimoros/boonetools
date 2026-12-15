<script>
  import { onMount } from 'svelte';
  import { createVisiblePoll } from './utils/visible-poll.js';
  import { formatLocalTime } from './utils/datetime.js';
  import {
    fetchAppLayerBaseFees,
    fetchAppLayerBaseLayerEarnings,
    fetchAppLayerLiveState,
    fetchAppLayerReservePayments
  } from './app-layer/api.js';
  import {
    APP_LAYER_BASE_FEES_MODEL,
    APP_LAYER_EARNINGS_MODEL,
    APP_LAYER_LIVE_STATE_MODEL,
    APP_LAYER_RESERVE_PAYMENTS_MODEL,
    createAppLayerLiveCoordinator,
    formatSpotPreviewBannerLabel,
    formatStreamStatusBadge
  } from './app-layer/live.js';
  import { TerminalAlert } from '$lib/components/terminal';
  import {
    EMPTY_INVENTORY,
    allocatePolAccruals,
    amountFromBase,
    buildPoolPrices,
    denomLabel,
    estimateUsd as estimateBalanceUsd,
    formatAddress,
    formatAssetAmount,
    formatDataSource,
    formatDateTime,
    formatTxId,
    formatWeekLabel,
    getTargetsForConfig as resolveTargetsForConfig,
    getWeeklyPriceRange,
    inventoryDisplay,
    normalizeReserveEvent as normalizeReservePayment,
    normalizeSettlementBuckets,
    parseCsv,
    pickAccruedValueRows,
    pickAggRows,
    pickPaidRows,
    staticArtifactLabel,
    summarizeAppLayerValue,
    summarizeCollectorInventory as buildCollectorInventory,
    summarizeHistory,
    targetRatePerSecond,
    targetSummary
  } from './app-layer/model.js';
  import AppLayerChart from './app-layer/Chart.svelte';
  import { normalizeGeneratedFees } from './app-layer/fee-pricing.js';

  const DATA_BASE = '/data/rujira-base-layer-fees';
  const THORCHAIN_NET_BASE = 'https://thorchain.net';
  const BASE_LAYER_COLLECTOR =
    'thor1txum04wp8ykqudphxy9prtwsd9jpcm2kwdaxctxeeyr6g0r0we9qpfdktr';
  const RESERVE_MODULE = 'thor1dheycdevq39qlkxs2a6wuuzyn4aqxhve4qxtxt';
  const THORCHAIN_POL_FUND = 'thor1glpf75rxtuu0mahvf0cqg27ek22x9w0uc5rkpcf9g0d9499pqcdql3fgen';
  const RUJI_STAKER_COLLECTOR =
    'thor13g83nn5ef4qzqeafp0508dnvkvm0zqr3sj7eefcn5umu65gqluusrml5cr';
  const RUJIRA_ECOSYSTEM_FUND =
    'thor1a7jvpduefq06c7deh9uthqsqmk8r7s78sm9lfj4dvym97ua4qjkq00ahef';

  const collectors = [
    {
      key: 'trade',
      name: 'RUJI Trade',
      address: 'thor1gm8q2gr25nzzsxzdp2mpja4hyvyhjlr4s6krcsgv2y953uu0js3qhwpus7',
      role: 'Orderbook revenue collector'
    },
    {
      key: 'core',
      name: 'Other Core Apps',
      address: 'thor1jduxxzpyyvrgzx7zcnl7e5cdj34tnq5jxy00a4wp86szye25dndq575c0y',
      role: 'Core app revenue collector'
    },
    {
      key: 'swap',
      name: 'RUJI Swap',
      address: 'thor1mcy9jtp4kzl8q2lvdgfgsl8jvqrf504uphkf0pz2p9wud8tsntesjvccew',
      role: 'Swap and Rujira-side fee-share collector'
    },
    {
      key: 'index',
      name: 'RUJI Index',
      address: 'thor132u9qpm9gfdqtgwxwl8ty409s6zmewfrum2k6wvtvtyphdn5urzsej764l',
      role: 'Index revenue collector'
    },
    {
      key: 'base',
      name: 'Base Layer Collector',
      address: BASE_LAYER_COLLECTOR,
      role: 'Final app-layer collector for TC Reserve and POL settlements'
    }
  ];

  const staticTargets = {
    trade: [
      { label: 'RUJI Swap collector', address: collectors[2].address, percent: 50 },
      { label: 'Base Layer Collector', address: BASE_LAYER_COLLECTOR, percent: 50 }
    ],
    core: [
      { label: 'RUJI Swap collector', address: collectors[2].address, percent: 50 },
      { label: 'Base Layer Collector', address: BASE_LAYER_COLLECTOR, percent: 50 }
    ],
    swap: [
      { label: 'RUJI staker collector', address: RUJI_STAKER_COLLECTOR, percent: 2 / 3 * 100 },
      { label: 'Rujira Ecosystem Fund', address: RUJIRA_ECOSYSTEM_FUND, percent: 1 / 3 * 100 }
    ],
    index: [{ label: 'RUJI Swap collector', address: collectors[2].address, percent: 100 }],
    base: [
      { label: 'TC Reserve', address: RESERVE_MODULE, percent: 2 / 3 * 100 },
      { label: 'THORChain POL Fund', address: THORCHAIN_POL_FUND, percent: 1 / 3 * 100 }
    ]
  };

  const addressLabels = {
    [BASE_LAYER_COLLECTOR]: 'Base Layer Collector',
    [RESERVE_MODULE]: 'TC Reserve',
    [THORCHAIN_POL_FUND]: 'THORChain POL Fund',
    [RUJI_STAKER_COLLECTOR]: 'RUJI staker collector',
    [RUJIRA_ECOSYSTEM_FUND]: 'Rujira Ecosystem Fund',
    [collectors[0].address]: 'RUJI Trade',
    [collectors[1].address]: 'Other Core Apps',
    [collectors[2].address]: 'RUJI Swap',
    [collectors[3].address]: 'RUJI Index'
  };

  const versionTimeline = [
    {
      date: '2025-06-02',
      collector: 'Base Layer Collector',
      event: 'Initialized on code 6',
      flow: 'RUNE target pointed directly to the TC Reserve module'
    },
    {
      date: '2025-06-02',
      collector: 'Other Core Apps',
      event: 'Initialized on code 6',
      flow: '50% target path included the Base Layer collector'
    },
    {
      date: '2025-08-29',
      collector: 'RUJI Trade',
      event: 'Initialized on code 6',
      flow: '50% target path included the Base Layer collector'
    },
    {
      date: '2026-04-30T07:19:00Z',
      collector: 'Current collectors',
      event: 'Migrated to code 157',
      flow: 'Expanded target denoms and route configs'
    },
    {
      date: '2026-04-30T18:28:00Z',
      collector: 'Current collectors',
      event: 'Migrated to code 159',
      flow: 'Current payment execution code'
    },
    {
      date: '2026-04-30T18:32:00Z',
      collector: 'Base Layer Collector',
      event: 'First observed RESERVE deposit',
      flow: 'Final payment from app-layer collector into TC Reserve'
    },
    {
      date: '2026-08-13T12:24:00Z',
      collector: 'RUJI Swap + Base Layer collectors',
      event: 'Target weights changed to 2:1',
      flow: 'RUJI side: stakers / Ecosystem Fund · Base side: TC Reserve / THORChain POL Fund'
    },
    {
      date: '2026-08-13T12:27:00Z',
      collector: 'Base Layer Collector',
      event: 'First observed split settlement',
      flow: 'New payouts settle 2/3 to TC Reserve and 1/3 to the POL Fund; earlier history remains Reserve-only'
    }
  ];

  const similarContracts = [
    {
      label: 'AUTO_revenue_converter',
      codeId: '6',
      address: 'thor1jjv0nu4pwh9swuv3q349fp54m59j60zc4nr6ztw3ajd8ggcyz3sqm79zlk',
      target: 'Owner address only'
    },
    {
      label: 'auto_v2_revenue_converter',
      codeId: '6',
      address: 'thor16nvznymm37g3jxq9n004aqu46v7563zc9wmvlgz6xglersx4cpgqkxuty9',
      target: 'Owner address only'
    },
    {
      label: 'rujira-revenue:test',
      codeId: '157',
      address: 'thor1qtyae4h665djc8vgkfmyavyg98e72nq8es3hmavqgnclvg79kl3sa8lxa2',
      target: 'Test target, not TC Reserve'
    },
    {
      label: 'liquidy-revenue:swap-router',
      codeId: '157',
      address: 'thor1fc2rcjp437wnm59q7f58wg9x6um7av9ky0cxgrksafqh8a7q8l6s9afslw',
      target: 'Swap-router target, not TC Reserve'
    }
  ];

  let weeklyRows = [];
  let reserveDailyRows = [];
  let reserveEvents = [];
  let reserveRecentEvents = [];
  let staticWeeklyRows = [];
  let staticReserveEvents = [];
  let staticReserveMeta = null;
  let generatedFees = null;
  let staticGeneratedFees = null;
  let inflows = null;
  let staticInflows = null;
  let meta = null;
  let configs = {};
  let histories = {};
  let balances = [];
  let collectorBalances = {};
  let collectorActions = {};
  let poolPrices = {};
  let runePriceUsd = 0;
  let reservePaymentsLoading = true;
  let generatedFeesLoading = true;
  let inflowsLoading = true;
  let liveLoading = true;
  let artifactsError = '';
  let reservePaymentsError = '';
  let reservePaymentsWarning = '';
  let generatedFeesError = '';
  let generatedFeesWarning = '';
  let inflowsError = '';
  let inflowsWarning = '';
  let liveError = '';
  let liveRouteWarning = '';
  let liveStateStale = false;
  let lastLiveRefresh = null;
  let dashboardRefreshRunning = false;
  let liveCoordinator = null;
  let streamState = {
    status: 'closed',
    generationId: null,
    headHeight: null,
    enabledModels: [],
    liveHintsEnabled: false,
    lastEventAt: null
  };
  let spotPreviews = [];

  let collectedChart;
  let accruedValueChart;
  let paymentChart;
  let polPaymentChart;
  let generatedFeesChart;

  // Two independent per-chart toggles: bucket size (daily default, weekly
  // option) and view (per-bucket bars vs cumulative line). The visible time
  // range defaults to 30 days, with all history available before dragging to zoom.
  let granularity = { accrued: 'daily', collected: 'daily', paid: 'daily', pol: 'daily', generated: 'daily' };
  let view = { accrued: 'bars', collected: 'bars', paid: 'bars', pol: 'bars', generated: 'bars' };
  let chartRange = { accrued: '30d', collected: '30d', paid: '30d', pol: '30d', generated: '30d' };
  let zoomed = { accrued: false, collected: false, paid: false, pol: false, generated: false };

  function setGranularity(key, value) {
    granularity = { ...granularity, [key]: value };
    resetZoom(key);
  }

  function setChartRange(key, value) {
    chartRange = { ...chartRange, [key]: value };
    resetZoom(key);
  }

  function setView(key, value) {
    view = { ...view, [key]: value };
    resetZoom(key);
  }

  const chartByKey = () => ({
    accrued: accruedValueChart,
    collected: collectedChart,
    paid: paymentChart,
    pol: polPaymentChart,
    generated: generatedFeesChart
  });

  function resetZoom(key) {
    chartByKey()[key]?.resetZoom();
    zoomed = { ...zoomed, [key]: false };
  }

  function markZoomed(key, active) {
    if (zoomed[key] !== active) zoomed = { ...zoomed, [key]: active };
  }

  const usd2 = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 2
  });
  const signedUsd2 = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 2,
    signDisplay: 'always'
  });
  const number2 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
  const number4 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
  const signedNumber4 = new Intl.NumberFormat('en-US', {
    maximumFractionDigits: 4,
    signDisplay: 'always'
  });

  $: settlementWeeklyRows = normalizeSettlementBuckets(weeklyRows, 'weekly');
  $: latestWeek = settlementWeeklyRows.at(-1) || null;
  $: reservePaymentMeta = meta || {};
  $: settlementFirstPaymentAt =
    reservePaymentMeta.firstSettlementAt || reservePaymentMeta.firstPaymentAt || reserveEvents[0]?.date || null;
  $: settlementLatestPaymentAt =
    reservePaymentMeta.latestSettlementAt || reservePaymentMeta.latestPaymentAt || reserveEvents.at(-1)?.date || null;
  $: recentEvents = reserveRecentEvents.length
    ? reserveRecentEvents.slice(0, 8)
    : reserveEvents.slice(-8).reverse();
  $: reservePaymentPendingBlocks = Number(reservePaymentMeta.pendingBlockCount || 0);
  $: reservePaymentBackfillLabel = reservePaymentMeta.backfillComplete
    ? 'backfill complete'
    : `${number2.format(reservePaymentPendingBlocks)} blocks queued`;
  $: reservePriceBasis =
    reservePaymentMeta.priceBasis ||
    'price basis unavailable for this fallback artifact';
  $: reservePaymentSource = formatDataSource(reservePaymentMeta.source);
  $: latestReservePrice = latestWeek?.settlement_rune_price_usd || latestWeek?.rune_price_usd || 0;
  $: reservePriceRange = getWeeklyPriceRange(settlementWeeklyRows, 'settlement_rune_price_usd');
  $: valuedGeneratedFees = normalizeGeneratedFees(generatedFees);
  $: generatedFeeRows = valuedGeneratedFees?.weekly || [];
  $: latestGeneratedFeeWeek = generatedFeeRows.at(-1) || null;
  $: generatedFeeMeta = valuedGeneratedFees?.meta || null;
  $: generatedFeeRoutes = valuedGeneratedFees?.routes || [];
  $: topGeneratedFeeRoutes = [...generatedFeeRoutes].sort((a, b) => b.unpriced_events - a.unpriced_events || b.priced_fee_usd - a.priced_fee_usd).slice(0, 8);
  $: totalGeneratedFeeRune =
    generatedFeeMeta?.totalLiquidityFeeRune || latestGeneratedFeeWeek?.cumulative_rune || 0;
  $: totalGeneratedFeeUsd = generatedFeeMeta ? generatedFeeMeta.totalLiquidityFeeUsd : null;
  $: generatedFeeUnpricedCount = generatedFeeMeta?.unpricedEventCount || 0;
  $: generatedFeeUnpricedRune = generatedFeeMeta?.unpricedFeeRune || 0;
  $: pricedGeneratedFeeUsd = generatedFeeMeta?.pricedLiquidityFeeUsd || 0;
  $: generatedFeeUsdLabel = feeUsdLabel(totalGeneratedFeeUsd, pricedGeneratedFeeUsd, generatedFeeUnpricedCount);
  $: generatedFeePricingNote = generatedFeeUnpricedCount
    ? `${number4.format(generatedFeeUnpricedRune)} RUNE in ${number2.format(generatedFeeUnpricedCount)} fee events is unpriced. ${usd2.format(pricedGeneratedFeeUsd)} is the known USD subtotal; USD totals remain incomplete.${generatedFeeMeta?.historyIncomplete ? ' Earlier fee history also has gaps.' : ''}`
    : generatedFeeMeta?.historyIncomplete ? `${usd2.format(pricedGeneratedFeeUsd)} known USD subtotal. Earlier fee history has gaps; all-time totals remain incomplete.` : '';
  function feeUsdLabel(value, knownUsd = 0, unpricedEvents = 0) {
    return Number.isFinite(value) ? usd2.format(value) : knownUsd > 0 ? `${usd2.format(knownUsd)} known` : unpricedEvents ? 'Unpriced' : 'Unavailable';
  }
  $: generatedFeeScope = generatedFeeMeta?.scope || 'pending generated-fee scan';
  $: generatedFeeSource = formatDataSource(generatedFeeMeta?.source);
  $: generatedFeeTrackedContracts = generatedFeeMeta?.trackedContracts || [];
  $: generatedFeePendingBlocks = Number(generatedFeeMeta?.pendingBlockCount || 0);
  $: generatedFeeBackfillLabel = generatedFeeMeta?.backfillComplete && !generatedFeePendingBlocks
    ? 'history indexed'
    : `history syncing · ${number2.format(generatedFeePendingBlocks)} blocks queued`;

  // Realized value to TC is the Reserve destination plus System Income. POL
  // capital remains visible but separate, and 01 is excluded because it is an
  // accrual boundary rather than another realized destination.
  $: totalReservePaidRune = Number(
    reservePaymentMeta.totalPaymentRune ?? latestWeek?.cumulative_rune ?? 0
  );
  $: totalReservePaidUsd = Number(
    reservePaymentMeta.totalPaymentUsd ?? latestWeek?.cumulative_usd ?? 0
  );
  $: totalPolPaidRune = Number(
    reservePaymentMeta.totalPolRune ?? latestWeek?.cumulative_pol_rune ?? 0
  );
  $: totalPolPaidUsd = Number(
    reservePaymentMeta.totalPolUsd ?? latestWeek?.cumulative_pol_usd ?? 0
  );
  $: reserveEventCount = Number(
    reservePaymentMeta.reserveEventCount ?? reservePaymentMeta.eventCount ?? 0
  );
  $: polEventCount = Number(reservePaymentMeta.polEventCount ?? 0);
  $: appLayerValue = summarizeAppLayerValue({
    reserveUsd: totalReservePaidUsd,
    polUsd: totalPolPaidUsd,
    liquidityFeeUsd: totalGeneratedFeeUsd
  });
  $: totalRealizedTcUsd = appLayerValue.realizedTcUsd;
  $: totalObservedOutputUsd = appLayerValue.totalTrackedUsd;
  $: benefitReserveShare = appLayerValue.reserveShare;
  $: benefitLpShare = appLayerValue.liquidityFeeShare;
  $: topTotalsLoading =
    (reservePaymentsLoading && !weeklyRows.length) ||
    (generatedFeesLoading && !generatedFeeRows.length);

  $: tcInflows = allocatePolAccruals(inflows);
  $: tcInflowsLoading = inflowsLoading;
  $: inflowRows = tcInflows?.weekly || [];
  $: inflowMeta = tcInflows?.meta || null;
  $: inflowDenomTotals = (inflows?.denomTotals || [])
    .slice()
    .sort((a, b) => Math.abs(b.usd || 0) - Math.abs(a.usd || 0))
    .slice(0, 8);
  $: totalInflowUsd = Number(
    inflowMeta?.totalInflowUsd ?? inflowRows.at(-1)?.cumulative_usd ?? 0
  );
  $: inflowOpeningUsd = Number(inflowMeta?.baselineInventoryUsd || 0);
  $: inflowNetNewUsd = Number(inflowMeta?.netNewInflowUsd || 0);
  $: totalPolAccruedUsd = Number(
    inflowMeta?.polAccruedUsd ?? inflowRows.at(-1)?.cumulative_pol_accrued_usd ?? 0
  );
  $: inflowDayCount = Number(inflowMeta?.dayCount || 0);
  $: totalAccruedValueUsd = totalGeneratedFeeUsd === null ? null : totalInflowUsd + totalGeneratedFeeUsd;
  $: accruedValueLoading =
    (tcInflowsLoading && !inflowRows.length) ||
    (generatedFeesLoading && !generatedFeeRows.length);
  $: polAccrualWeeklyRows = inflowRows.map((row) => {
    const settlement = settlementWeeklyRows.find(
      (candidate) => candidate.week_start === row.week_start
    );
    return {
      ...row,
      observed_pol_payments: settlement?.pol_payments || 0,
      observed_pol_rune: settlement?.pol_rune || 0,
      observed_pol_usd: settlement?.pol_usd || 0
    };
  });

  $: collectorInventories = Object.fromEntries(
    collectors.map((collector) => [
      collector.key,
      summarizeCollectorInventory(
        configs[collector.key],
        Object.prototype.hasOwnProperty.call(collectorBalances, collector.key)
          ? collectorBalances[collector.key]
          : null,
        collectorActions[collector.key]
      )
    ])
  );
  $: baseInventory = collectorInventories.base || EMPTY_INVENTORY;
  $: baseRoutableInventoryUsd = baseInventory.eligible.pricedUsd + baseInventory.conversion.pricedUsd;
  $: appCollectorInventoryUsd = collectors
    .filter((collector) => collector.key !== 'base')
    .reduce((sum, collector) => sum + (collectorInventories[collector.key]?.pricedUsd || 0), 0);
  $: targetMap = Object.fromEntries(
    collectors.map((collector) => [
      collector.key,
      getTargetsForConfig(collector.key, configs[collector.key])
    ])
  );
  $: baseShares = Object.fromEntries(
    collectors.map((collector) => [
      collector.key,
      (targetMap[collector.key] || []).find((target) => target.address === BASE_LAYER_COLLECTOR)
        ?.percent || 0
    ])
  );
  $: upstreamBaseBoundUsd = ['trade', 'core'].reduce((sum, key) => {
    const inventory = collectorInventories[key] || EMPTY_INVENTORY;
    const routableUsd = inventory.eligible.pricedUsd + inventory.conversion.pricedUsd;
    return sum + routableUsd * ((baseShares[key] || 0) / 100);
  }, 0);
  $: pendingKnownUsd = baseRoutableInventoryUsd + upstreamBaseBoundUsd;
  $: pendingTcRetainedUsd = pendingKnownUsd * 2 / 3;
  $: historyLabels = Object.fromEntries(
    collectors.map((collector) => [
      collector.key,
      summarizeHistory(histories[collector.key] || [])
    ])
  );
  $: latestCodeIds = Object.fromEntries(
    collectors.map((collector) => [
      collector.key,
      histories[collector.key]?.at(-1)?.code_id || (configs[collector.key] ? 'live' : '...')
    ])
  );
  $: topBalances = balances
    .map((balance) => ({
      ...balance,
      amountDisplay: formatAssetAmount(balance),
      usdValue: estimateUsd(balance)
    }))
    .filter((balance) => Number(balance.amount) > 0)
    .sort((a, b) => (b.usdValue || 0) - (a.usdValue || 0))
    .slice(0, 8);
  $: baseRuneRatePerSecond = targetRatePerSecond(configs.base, 'rune');

  $: streamBadge = formatStreamStatusBadge(streamState);
  $: spotPreviewHeading = formatSpotPreviewBannerLabel(spotPreviews);
  $: modelFreshnessLabel = liveError
    ? 'MODEL DEGRADED'
    : liveStateStale && lastLiveRefresh
      ? `MODEL STALE · ${formatLocalTime(lastLiveRefresh)}`
      : lastLiveRefresh
        ? `AS OF ${formatLocalTime(lastLiveRefresh)}`
        : liveLoading
          ? 'MODEL SYNCING'
          : 'MODEL PENDING';

  $: accruedValuePick = pickAccruedValueRows(tcInflows, valuedGeneratedFees, granularity.accrued);
  $: collectedPick = pickAggRows(tcInflows, granularity.collected);
  $: paidPick = pickPaidRows(reserveEvents, weeklyRows, granularity.paid, reserveDailyRows);
  $: polPick = pickAggRows(tcInflows, granularity.pol);
  $: generatedPick = pickAggRows(valuedGeneratedFees, granularity.generated);

  async function refreshDashboard(options = {}) {
    if (dashboardRefreshRunning) return;
    dashboardRefreshRunning = true;
    try {
      const results = await Promise.all([
        refreshLiveState(options),
        refreshBaseLayerEarnings(options),
        refreshReservePayments(options),
        refreshGeneratedFees(options)
      ]);
      return results.every(Boolean);
    } finally {
      dashboardRefreshRunning = false;
    }
  }

  onMount(() => {
    let refreshTimer;
    let mounted = true;

    liveCoordinator = createAppLayerLiveCoordinator({
      refreshLiveState: (opts) => refreshLiveState(opts),
      refreshEarnings: (opts) => refreshBaseLayerEarnings(opts),
      refreshReservePayments: (opts) => refreshReservePayments(opts),
      refreshBaseFees: (opts) => refreshGeneratedFees(opts),
      onStateChange: (snapshot) => {
        if (!mounted) return;
        streamState = snapshot.streamState;
        spotPreviews = snapshot.spotPreviews;
      }
    });
    liveCoordinator.start();

    refreshDashboard().then(async (complete) => {
      if (!mounted) return;
      if (!complete) {
        await loadArtifacts();
        if (mounted) await refreshDashboard({ silent: true });
      }
      if (mounted) {
        refreshTimer = createVisiblePoll(
          () => refreshDashboard({ silent: true }),
          { intervalMs: 120_000, immediate: false }
        );
      }
    });

    return () => {
      mounted = false;
      refreshTimer?.stop();
      liveCoordinator?.stop();
      liveCoordinator = null;
    };
  });

  async function fetchDataFile(name, parser = (value) => value) {
    const response = await fetch(`${DATA_BASE}/${name}`);
    if (!response.ok) {
      throw new Error(`${response.status} ${response.statusText}`);
    }
    return parser(await response.text());
  }

  async function loadArtifacts() {
    try {
      artifactsError = '';
      generatedFeesError = '';
      generatedFeesWarning = '';
      const [csvRows, eventRows, metaJson, generatedFeesResult, inflowsResult] = await Promise.all([
        fetchDataFile('rujira-base-layer-fees.csv', parseCsv),
        fetchDataFile('rujira-base-layer-fees-events.json', JSON.parse),
        fetchDataFile('rujira-base-layer-fees-meta.json', JSON.parse),
        fetchDataFile('rujira-app-layer-swap-fees.json', JSON.parse).catch((error) => ({
          __error: error.message
        })),
        fetchDataFile('rujira-base-layer-inflows.json', JSON.parse).catch((error) => ({
          __error: error.message
        }))
      ]);

      staticWeeklyRows = csvRows;
      staticReserveEvents = eventRows.map((event) => normalizeReserveEvent(event, csvRows));
      staticReserveMeta = metaJson;
      if (generatedFeesResult?.__error) {
        staticGeneratedFees = null;
      } else {
        staticGeneratedFees = generatedFeesResult;
      }
      if (inflowsResult?.__error) {
        inflows = null;
        staticInflows = null;
        inflowsError = `Base Layer earnings artifact — ${inflowsResult.__error}; run scripts/rujira-base-layer-inflows.mjs to generate it`;
      } else {
        inflows = inflowsResult;
        staticInflows = inflowsResult;
        inflowsError = '';
      }
    } catch (error) {
      artifactsError = error.message;
    } finally {
      if (!staticInflows) inflowsLoading = false;
    }
  }

  async function refreshBaseLayerEarnings(options = {}) {
    const generation = liveCoordinator?.beginLaneRequest('earnings');
    try {
      if (!options.silent || !inflows) inflowsLoading = true;
      inflowsError = '';
      inflowsWarning = '';
      const payload = await fetchAppLayerBaseLayerEarnings({ forceRefresh: Boolean(options.forceRefresh) });
      if (liveCoordinator && generation != null && !liveCoordinator.isCurrentLaneRequest('earnings', generation)) {
        return true;
      }
      if (!Array.isArray(payload?.daily) || !Array.isArray(payload?.weekly)) {
        throw new Error('invalid Base Layer earnings payload');
      }
      inflows = payload;
      liveCoordinator?.commitAuthoritative(APP_LAYER_EARNINGS_MODEL, payload, { generation });
      if (payload?.meta?.stale) {
        inflowsWarning = `Base Layer earnings backend is stale as of ${formatDateTime(payload.meta.generatedAt)}`;
      }
      return true;
    } catch (error) {
      if (liveCoordinator && generation != null && !liveCoordinator.isCurrentLaneRequest('earnings', generation)) {
        return true;
      }
      if (inflows?.meta?.live) {
        inflowsWarning = `Base Layer earnings backend — ${error.message}; using last successful backend payload from ${formatDateTime(inflows.meta.generatedAt)}`;
      } else if (inflows) {
        inflowsWarning = `Base Layer earnings backend — ${error.message}; using ${staticArtifactLabel(staticInflows?.meta)}`;
      } else {
        inflowsError = `Base Layer earnings backend — ${error.message}`;
      }
      return false;
    } finally {
      if (!liveCoordinator || generation == null || liveCoordinator.isCurrentLaneRequest('earnings', generation)) {
        inflowsLoading = false;
      }
    }
  }

  async function refreshReservePayments(options = {}) {
    const generation = liveCoordinator?.beginLaneRequest('reservePayments');
    try {
      if (!options.silent || !weeklyRows.length) reservePaymentsLoading = true;
      reservePaymentsError = '';
      reservePaymentsWarning = '';
      const payload = await fetchAppLayerReservePayments({ forceRefresh: Boolean(options.forceRefresh) });
      if (liveCoordinator && generation != null && !liveCoordinator.isCurrentLaneRequest('reservePayments', generation)) {
        return true;
      }
      if (!Array.isArray(payload?.weekly) || !Array.isArray(payload?.events)) {
        throw new Error('invalid reserve-payment payload');
      }
      const staticEventCount = Number(staticReserveMeta?.eventCount || 0);
      const dbEventCount = Number(payload?.meta?.eventCount || 0);
      if (staticEventCount > dbEventCount && !payload?.meta?.backfillComplete && staticWeeklyRows.length) {
        weeklyRows = staticWeeklyRows;
        reserveDailyRows = [];
        reserveEvents = staticReserveEvents;
        reserveRecentEvents = staticReserveEvents.slice().reverse();
        meta = {
          ...staticReserveMeta,
          dbBackfill: payload.meta || {},
          backfillComplete: false,
          pendingBlockCount: payload.meta?.pendingBlockCount || 0,
          fetchedBlockCount: payload.meta?.fetchedBlockCount || 0
        };
        reservePaymentsWarning = `reserve-payment DB backfill in progress — ${dbEventCount}/${staticEventCount} events loaded; using ${staticArtifactLabel(staticReserveMeta)}`;
        return;
      }
      weeklyRows = payload.weekly;
      reserveDailyRows = Array.isArray(payload.daily) ? payload.daily : [];
      reserveEvents = payload.events.map((event) => normalizeReserveEvent(event, payload.weekly));
      reserveRecentEvents = (Array.isArray(payload.recent_events)
        ? payload.recent_events
        : payload.events.slice().reverse())
        .map((event) => normalizeReserveEvent(event, payload.weekly));
      meta = payload.meta || {};
      liveCoordinator?.commitAuthoritative(APP_LAYER_RESERVE_PAYMENTS_MODEL, payload, { generation });
      return true;
    } catch (error) {
      if (liveCoordinator && generation != null && !liveCoordinator.isCurrentLaneRequest('reservePayments', generation)) {
        return true;
      }
      if (weeklyRows.length) {
        reservePaymentsWarning = `reserve-payment DB — ${error.message}; using last successful payload`;
      } else if (staticWeeklyRows.length) {
        weeklyRows = staticWeeklyRows;
        reserveDailyRows = [];
        reserveEvents = staticReserveEvents;
        reserveRecentEvents = staticReserveEvents.slice().reverse();
        meta = staticReserveMeta;
        reservePaymentsWarning = `reserve-payment DB — ${error.message}; using ${staticArtifactLabel(staticReserveMeta)}`;
      } else {
        reservePaymentsError = `reserve-payment DB — ${error.message}`;
      }
      return false;
    } finally {
      if (!liveCoordinator || generation == null || liveCoordinator.isCurrentLaneRequest('reservePayments', generation)) {
        reservePaymentsLoading = false;
      }
    }
  }

  async function refreshGeneratedFees(options = {}) {
    const generation = liveCoordinator?.beginLaneRequest('baseFees');
    try {
      if (!options.silent || !generatedFees) generatedFeesLoading = true;
      generatedFeesError = '';
      generatedFeesWarning = '';
      const payload = await fetchAppLayerBaseFees({ forceRefresh: Boolean(options.forceRefresh) });
      if (liveCoordinator && generation != null && !liveCoordinator.isCurrentLaneRequest('baseFees', generation)) {
        return true;
      }
      if (!Array.isArray(payload?.weekly)) {
        throw new Error('invalid generated-fee payload');
      }
      generatedFees = payload;
      liveCoordinator?.commitAuthoritative(APP_LAYER_BASE_FEES_MODEL, payload, { generation });
      return true;
    } catch (error) {
      if (liveCoordinator && generation != null && !liveCoordinator.isCurrentLaneRequest('baseFees', generation)) {
        return true;
      }
      if (generatedFees) {
        generatedFeesWarning = `generated-fee DB — ${error.message}; using last successful payload`;
      } else if (staticGeneratedFees) {
        generatedFees = staticGeneratedFees;
        generatedFeesWarning = `generated-fee DB — ${error.message}; using ${staticArtifactLabel(staticGeneratedFees?.meta, 'narrow Base Collector conversion fallback')} (not comparable to the broad backend activity series)`;
      } else {
        generatedFeesError = `generated-fee DB — ${error.message}`;
      }
      return false;
    } finally {
      if (!liveCoordinator || generation == null || liveCoordinator.isCurrentLaneRequest('baseFees', generation)) {
        generatedFeesLoading = false;
      }
    }
  }

  async function refreshLiveState(options = {}) {
    const generation = liveCoordinator?.beginLaneRequest('liveState');
    try {
      if (!options.silent || !lastLiveRefresh) liveLoading = true;
      liveError = '';
      liveRouteWarning = '';
      const liveState = await fetchAppLayerLiveState({ forceRefresh: Boolean(options.forceRefresh) });
      if (liveCoordinator && generation != null && !liveCoordinator.isCurrentLaneRequest('liveState', generation)) {
        return true;
      }

      runePriceUsd = amountFromBase(liveState.network?.rune_price_in_tor);
      poolPrices = buildPoolPrices(liveState.pools || []);
      balances = liveState.balances || [];
      collectorBalances = liveState.collector_balances || { base: balances };
      collectorActions = liveState.actions || {};
      configs = liveState.configs || {};
      histories = liveState.histories || {};
      liveRouteWarning = liveState.warning || '';
      liveStateStale = Boolean(liveState.stale);
      lastLiveRefresh = new Date(liveState.as_of || liveState.fetched_at || Date.now());
      liveCoordinator?.commitAuthoritative(APP_LAYER_LIVE_STATE_MODEL, liveState, { generation });
      return true;
    } catch (error) {
      if (liveCoordinator && generation != null && !liveCoordinator.isCurrentLaneRequest('liveState', generation)) {
        return true;
      }
      liveError = error.message;
      return false;
    } finally {
      if (!liveCoordinator || generation == null || liveCoordinator.isCurrentLaneRequest('liveState', generation)) {
        liveLoading = false;
      }
    }
  }

  function getTargetsForConfig(collectorKey, config) {
    return resolveTargetsForConfig(collectorKey, config, { staticTargets, addressLabels });
  }

  function normalizeReserveEvent(event, priceRows = weeklyRows) {
    return normalizeReservePayment(event, priceRows);
  }

  function pricingContext() {
    return { runePriceUsd, poolPrices };
  }

  function estimateUsd(balance) {
    return estimateBalanceUsd(balance, pricingContext());
  }

  function summarizeCollectorInventory(config, balanceRows, actionRows) {
    return buildCollectorInventory(config, balanceRows, actionRows, pricingContext());
  }

  function addressUrl(address) {
    return `${THORCHAIN_NET_BASE}/address/${address}`;
  }

  function txUrl(txId) {
    return `${THORCHAIN_NET_BASE}/tx/${txId}`;
  }

</script>

<section class="terminal">
  <div class="head">
    <div class="head-top">
      <div class="head-left">
        <span class="prompt">$</span>
        <span class="cmd">track</span>
        <span class="arg">--app-layer → --base-layer</span>
      </div>
      <div class="head-right">
        <span
          class="status status-pill"
          title={streamState.generationId ? `Shared SSE stream (${streamState.generationId})` : 'Live event stream status'}
        >
          <span class="dot" class:ok={streamBadge.tone === 'ok'} class:warn={streamBadge.tone === 'warn'}></span>
          {streamBadge.label}
        </span>
        <span class="sep">│</span>
        <span
          class="status model-asof"
          class:warn={liveError || liveStateStale}
          title={lastLiveRefresh ? `Authoritative live-state model as of ${formatDateTime(lastLiveRefresh)}` : 'Authoritative live-state model freshness'}
        >
          <span
            class="dot static-dot"
            class:ok={!liveError && !liveStateStale && !liveLoading && Boolean(lastLiveRefresh)}
            class:warn={liveError || liveStateStale}
          ></span>
          {modelFreshnessLabel}
        </span>
        <span class="sep">│</span>
        <button class="refresh" on:click={() => refreshDashboard({ forceRefresh: true })} disabled={dashboardRefreshRunning}>
          <span class="bracket">[</span><span class="key">R</span><span class="bracket">]</span>
          {dashboardRefreshRunning ? 'refreshing' : 'refresh'}
        </button>
      </div>
    </div>
    <h1 class="title">APP LAYER <span class="arrow">→</span> BASE LAYER<span class="cursor">_</span></h1>
    <p class="lede">
      App-layer fees are measured first at the <b class="k-collected">01 TC-retained accrual</b>
      boundary, using 100% through Aug 12 and the contract's two-thirds share from Aug 13, then shown
      separately as <b class="k-paid">02 TC Reserve settlement</b>, <b class="k-pol">P POL settlement</b>,
      and <b class="k-generated">03 liquidity fees</b> generated on THORChain pools. The dedicated
      POL chart tracks the one-third share on its earnings date. <b class="k-benefit">Σ realized value to TC</b>
      = 02 Reserve + 03 System Income; POL settlement is reported beside that total.
    </p>
    <div class="rule"></div>
  </div>

  {#if artifactsError || reservePaymentsError || reservePaymentsWarning || generatedFeesError || generatedFeesWarning || inflowsError || inflowsWarning || liveError || liveRouteWarning}
    <div class="alerts">
      {#if artifactsError}
        <TerminalAlert tone="err">artifact data — {artifactsError}</TerminalAlert>
      {/if}
      {#if inflowsError}
        <TerminalAlert tone="warn">{inflowsError}</TerminalAlert>
      {/if}
      {#if inflowsWarning}
        <TerminalAlert tone="warn">{inflowsWarning}</TerminalAlert>
      {/if}
      {#if generatedFeesError}
        <TerminalAlert tone="warn">{generatedFeesError}</TerminalAlert>
      {/if}
      {#if reservePaymentsError}
        <TerminalAlert tone="warn">{reservePaymentsError}</TerminalAlert>
      {/if}
      {#if reservePaymentsWarning}
        <TerminalAlert tone="warn">{reservePaymentsWarning}</TerminalAlert>
      {/if}
      {#if generatedFeesWarning}
        <TerminalAlert tone="warn">{generatedFeesWarning}</TerminalAlert>
      {/if}
      {#if liveError}
        <TerminalAlert tone="warn">live state — {liveError}</TerminalAlert>
      {/if}
      {#if liveRouteWarning}
        <TerminalAlert tone="warn">{liveRouteWarning}</TerminalAlert>
      {/if}
    </div>
  {/if}

  {#if spotPreviews.length}
    <section class="spot-preview-banner" aria-live="polite" aria-label="Recent spot-estimated App Layer events">
      <div class="spot-preview-head">
        <div class="spot-preview-title">
          <span class="title-marker amber">▌</span>
          <span class="spot-preview-label">{spotPreviewHeading}</span>
        </div>
        <span class="spot-preview-meta">[unconfirmed · excluded from authoritative totals]</span>
      </div>
      <ul class="spot-preview-list">
        {#each spotPreviews as item (item.id)}
          <li class="spot-preview-row">
            <span class="spot-kind" class:fee={item.kind === 'base_fee'}>
              {item.kind === 'base_fee' ? 'BASE FEE' : 'SETTLEMENT'}
            </span>
            <span class="spot-detail">
              {#if item.height}#{number2.format(item.height)}{/if}
              {#if item.blockTime} · {formatLocalTime(item.blockTime)}{/if}
              {#if item.kind === 'reserve_payment'}
                {#if item.reserveEventCount || item.polEventCount}
                  · {item.reserveEventCount ? `${item.reserveEventCount} Reserve` : ''}{item.reserveEventCount && item.polEventCount ? ' + ' : ''}{item.polEventCount ? `${item.polEventCount} POL` : ''}
                {:else}
                  · {item.eventCount} event{item.eventCount === 1 ? '' : 's'}
                {/if}
              {:else}
                · {item.eventCount} swap{item.eventCount === 1 ? '' : 's'}{item.pools.length ? ` · ${item.pools.slice(0, 2).join(', ')}` : ''}
              {/if}
            </span>
            <span class="spot-rune">{number4.format(item.amountRune)} RUNE</span>
            <span
              class="spot-usd"
              class:pending={item.usdPending}
              title={item.usdPending
                ? (item.kind === 'base_fee' ? 'Waiting for hourly RUNE/USD pricing' : 'Waiting for daily RUNE/USD pricing')
                : `Spot estimate at $${number4.format(item.spotRunePriceUsd)}/RUNE${item.spotPriceAsOf ? ` (${formatDateTime(item.spotPriceAsOf)})` : ''}`}
            >
              {item.usdPending ? 'USD PENDING' : `~${usd2.format(item.spotUsdEstimate)}`}
            </span>
          </li>
        {/each}
      </ul>
    </section>
  {/if}

  <!-- ============ FLOW OF FUNDS ============ -->
  <section class="block flowmap-block">
    <div class="block-head">
      <div class="block-title">
        <span class="title-marker">▌</span>
        <h2>flow of funds</h2>
      </div>
      <div class="block-meta">
        {#if lastLiveRefresh}
          [live config {formatDateTime(lastLiveRefresh)}]
        {:else}
          [pending live refresh]
        {/if}
      </div>
    </div>

    <div class="fmap">
      <div class="fnode dim" style="grid-area: apps;">
        <span class="fnode-kicker">source</span>
        <strong class="fnode-name">Rujira Apps</strong>
        <p class="fnode-sub">
          RUJI Trade · RUJI Swap · RUJI Index · core apps — trading fees accrue continuously
        </p>
      </div>

      <div class="fpipe neutral" style="grid-area: p1;">
        <span class="fpipe-tag">fees</span>
        <span class="fpipe-line"></span>
        <span class="fpipe-arrow">▶</span>
      </div>

      <div class="fnode dim" style="grid-area: cols;">
        <span class="fnode-kicker">app collectors</span>
        <strong class="fnode-name">Revenue Collectors</strong>
        <strong class="fnode-fig neutral">{liveLoading ? '—' : usd2.format(appCollectorInventoryUsd)}</strong>
        <p class="fnode-sub">currently held across trade / core / swap / index collectors</p>
      </div>

      <div class="fpipe amber" style="grid-area: p2;">
        <span class="fpipe-tag">{liveLoading || !baseShares.trade ? '≈50%' : `${baseShares.trade.toFixed(0)}%`} of trade + core</span>
        <span class="fpipe-line"></span>
        <span class="fpipe-arrow">▶</span>
      </div>

      <a class="fnode amber stage" style="grid-area: base;" href="#chart-collected">
        <span class="fnode-kicker"><i>01</i> retained</span>
        <strong class="fnode-name">Base Layer Value for TC</strong>
        <strong class="fnode-fig">{tcInflowsLoading ? '—' : usd2.format(totalInflowUsd)}</strong>
        <p class="fnode-sub">
          {liveLoading ? '—' : usd2.format(pendingTcRetainedUsd)} of current pending value at the 2/3 TC share
        </p>
      </a>

      <div class="fpipe green" style="grid-area: p3;">
        <span class="fpipe-tag">RUNE drip · 2:1 split{baseRuneRatePerSecond > 0 ? ` · ${number4.format(baseRuneRatePerSecond)}/s cap` : ''}</span>
        <span class="fpipe-line"></span>
        <span class="fpipe-arrow">▶</span>
      </div>

      <div class="fdestinations" style="grid-area: reserve;">
        <a class="fnode green stage" href="#chart-paid">
          <span class="fnode-kicker"><i>02</i> settled</span>
          <strong class="fnode-name">TC Reserve</strong>
          <strong class="fnode-fig">{reservePaymentsLoading && !weeklyRows.length ? '—' : usd2.format(totalReservePaidUsd)}</strong>
          <p class="fnode-sub">{number2.format(reserveEventCount)} Reserve deposits · realized value to TC</p>
        </a>
        <a class="fnode amber stage" href="#chart-pol">
          <span class="fnode-kicker"><i>P</i> settled</span>
          <strong class="fnode-name">THORChain POL Settlement</strong>
          <strong class="fnode-fig">{reservePaymentsLoading && !weeklyRows.length ? '—' : usd2.format(totalPolPaidUsd)}</strong>
          <p class="fnode-sub">{number2.format(polEventCount)} POL transfers · {number2.format(totalPolPaidRune)} RUNE at dispersal</p>
        </a>
      </div>

      <div class="fpipe-v neutral" style="grid-area: pv;">
        <span class="fpipe-tag">{liveLoading || !baseShares.trade ? '≈50%' : `${(100 - baseShares.trade).toFixed(0)}%`}</span>
        <span class="fpipe-line-v"></span>
        <span class="fpipe-arrow">▼</span>
      </div>

      <div class="fnode dim faded" style="grid-area: stak;">
        <span class="fnode-kicker">out of scope</span>
        <strong class="fnode-name">RUJI Stakers + Ecosystem Fund</strong>
        <p class="fnode-sub">the Rujira half of trade + core revenue now splits 2:1 after the Swap collector</p>
      </div>

      <div class="fchannel" style="grid-area: chan;">
        <div class="fchannel-rail">
          <span class="fchannel-note">every conversion swap and app trade also routes through TC pools…</span>
          <span class="fpipe-line blue-line"></span>
          <span class="fpipe-arrow blue-arrow">▶</span>
        </div>
        <a class="fnode blue stage fchannel-node" href="#chart-generated">
          <span class="fnode-kicker"><i>03</i> generated</span>
          <strong class="fnode-name">TC Liquidity Fees</strong>
          <strong class="fnode-fig">{generatedFeesLoading && !generatedFeeRows.length ? '—' : generatedFeeUsdLabel}</strong>
          <p class="fnode-sub">flows to THORChain System Income; counted in Σ beside Reserve, while POL capital stays separate</p>
        </a>
      </div>
    </div>

    <div class="flow-legend">
      <span><b class="k-collected">01</b> Base Layer accrual · 100% before cutover, then 2/3 retained for TC</span>
      <span class="legend-arrow">→</span>
      <span>held &amp; converted to RUNE</span>
      <span class="legend-arrow">→</span>
      <span><b class="k-paid">02</b> settles to the TC Reserve</span>
      <span class="legend-sep">│</span>
      <span><b class="k-pol">P</b> settles the separate one-third leg from Aug 13; its chart tracks earnings-date accrual</span>
      <span class="legend-sep">│</span>
      <span><b class="k-generated">03</b> pool fees generated along the way flow to System Income</span>
      <span class="legend-sep">│</span>
      <span><b class="k-benefit">Σ</b> realized value to TC = Reserve + System Income; POL excluded</span>
    </div>
  </section>

  <!-- ============ TOTAL BENEFIT ============ -->
  <article class="benefit-hero">
    <div class="benefit-hero-main">
      <div class="metric-head">
        <span class="benefit-hero-sigma">Σ</span>
        <span class="metric-label">realized value to tc</span>
      </div>
      <strong class="benefit-hero-value">{topTotalsLoading ? '—' : feeUsdLabel(totalRealizedTcUsd, totalReservePaidUsd + pricedGeneratedFeeUsd, generatedFeeUnpricedCount)}</strong>
      <small class="metric-foot">
        {#if generatedFeePricingNote}{generatedFeePricingNote}<br />{/if}
        <b class="k-paid">02</b> TC Reserve + <b class="k-generated">03</b> System Income · excludes accrual lane 01 and separate POL capital
      </small>
    </div>
    <div class="benefit-hero-split">
      <div class="benefit-hero-leg green">
        <span>02 → tc reserve</span>
        <strong>{reservePaymentsLoading && !weeklyRows.length ? '—' : usd2.format(totalReservePaidUsd)}</strong>
        <small>{totalRealizedTcUsd > 0 ? `${benefitReserveShare.toFixed(0)}% of Σ` : 'realized'}</small>
      </div>
      <div class="benefit-hero-leg blue">
        <span>03 → system income</span>
        <strong>{generatedFeesLoading && !generatedFeeRows.length ? '—' : generatedFeeUsdLabel}</strong>
        <small>{totalRealizedTcUsd > 0 ? `${benefitLpShare.toFixed(0)}% of Σ` : 'liq fees'}</small>
      </div>
      <div class="benefit-hero-leg amber separate">
        <span>P → pol settled</span>
        <strong>{reservePaymentsLoading && !weeklyRows.length ? '—' : usd2.format(totalPolPaidUsd)}</strong>
        <small>outside Σ · {topTotalsLoading ? '—' : feeUsdLabel(totalObservedOutputUsd, totalReservePaidUsd + totalPolPaidUsd + pricedGeneratedFeeUsd, generatedFeeUnpricedCount)} total observed paid outputs</small>
      </div>
    </div>
  </article>

  <!-- ============ METRICS ============ -->
  <div class="metric-grid">
    <article class="metric">
      <div class="metric-head">
        <span class="metric-idx amber-i">01</span>
        <span class="metric-label">app-layer earnings retained for tc</span>
      </div>
      <strong class="metric-value">{tcInflowsLoading ? '—' : usd2.format(totalInflowUsd)}</strong>
      <small class="metric-foot">
        {inflowMeta ? `${usd2.format(inflowOpeningUsd)} opening + ${usd2.format(inflowNetNewUsd)} retained` : 'earnings data pending'}
      </small>
    </article>
    <article class="metric">
      <div class="metric-head">
        <span class="metric-idx">02</span>
        <span class="metric-label">tc reserve settlement</span>
      </div>
      <strong class="metric-value">{reservePaymentsLoading && !weeklyRows.length ? '—' : usd2.format(totalReservePaidUsd)}</strong>
      <small class="metric-foot">{number2.format(totalReservePaidRune)} RUNE · counted in Σ at dispersal</small>
    </article>
    <article class="metric">
      <div class="metric-head">
        <span class="metric-idx pol-i">P</span>
        <span class="metric-label">pol capital settled</span>
      </div>
      <strong class="metric-value">{reservePaymentsLoading && !weeklyRows.length ? '—' : usd2.format(totalPolPaidUsd)}</strong>
      <small class="metric-foot">{number2.format(totalPolPaidRune)} RUNE · observed at dispersal, including inherited backlog</small>
    </article>
    <article class="metric">
      <div class="metric-head">
        <span class="metric-idx blue-i">03</span>
        <span class="metric-label">tc liq fees generated</span>
      </div>
      <strong class="metric-value">
        {generatedFeesLoading && !generatedFeeRows.length ? '—' : generatedFeeUsdLabel}
      </strong>
      <small class="metric-foot">{number4.format(totalGeneratedFeeRune)} RUNE · System Income side of Σ{generatedFeeUnpricedCount ? ` · ${number4.format(generatedFeeUnpricedRune)} RUNE unpriced` : ''}</small>
    </article>
  </div>

  <!-- ============ TC-RETAINED ACCRUED VALUE ============ -->
  <section class="block" id="chart-accrued-value">
    <div class="block-head">
      <div class="block-title">
        <span class="title-marker">▌</span>
        <h2>tc-retained accrued value · 01 + 03</h2>
      </div>
      <div class="chart-controls green-t">
        <div class="mode-toggle">
          <button class:active={view.accrued === 'bars'} aria-pressed={view.accrued === 'bars'} on:click={() => setView('accrued', 'bars')}>[bars]</button>
          <button class:active={view.accrued === 'cumulative'} aria-pressed={view.accrued === 'cumulative'} on:click={() => setView('accrued', 'cumulative')}>[cumul]</button>
        </div>
        <span class="ctrl-div">·</span>
        <div class="mode-toggle">
          <button class:active={chartRange.accrued === '30d'} aria-pressed={chartRange.accrued === '30d'} on:click={() => setChartRange('accrued', '30d')}>[30d]</button>
          <button class:active={chartRange.accrued === 'all'} aria-pressed={chartRange.accrued === 'all'} on:click={() => setChartRange('accrued', 'all')}>[all]</button>
        </div>
        <span class="ctrl-div">·</span>
        <span class="zoom-hint">drag to zoom</span>
        <button class="zoom-reset" on:click={() => resetZoom('accrued')} disabled={!zoomed.accrued}>[reset]</button>
      </div>
    </div>
    <p class="block-lede">
      Each bar combines TC-retained Base Layer earnings from <b class="k-collected">01</b>
      with non-overlapping TC liquidity fees from <b class="k-generated">03</b> in the same UTC
      bucket. Current cumulative TC-retained value: {accruedValueLoading ? '—' : feeUsdLabel(totalAccruedValueUsd, totalInflowUsd + pricedGeneratedFeeUsd, generatedFeeUnpricedCount)}.
      {#if generatedFeePricingNote}{generatedFeePricingNote}{/if}
      Lane 01 retains 100% before the Aug 13, 2026 UTC bucket and two-thirds beginning with that
      daily bucket; the other third accrues to the separate P chart. Settlement timing does not
      alter either series, and pre-cutover inventory paid later is not recast as new POL accrual.
    </p>
    <div class="chart-frame">
      <AppLayerChart bind:this={accruedValueChart} chartKey="accrued" pick={accruedValuePick}
          view={view.accrued} range={chartRange.accrued} onZoom={(active) => markZoomed('accrued', active)}
          loading={accruedValueLoading} loadingText="loading TC-retained accrued value sources" emptyText="no aligned 01 + 03 rows available"
          ariaLabel="Daily, weekly, and cumulative TC-retained app value from 01 plus 03" />
    </div>
  </section>

  <!-- ============ 01 COLLECTED ============ -->
  <section class="block" id="chart-collected">
    <div class="block-head">
      <div class="block-title">
        <span class="title-marker amber">▌</span>
        <h2>01 · app-layer earnings retained for tc</h2>
      </div>
      <div class="chart-controls amber-t">
        <div class="mode-toggle">
          <button class:active={view.collected === 'bars'} aria-pressed={view.collected === 'bars'} on:click={() => setView('collected', 'bars')}>[bars]</button>
          <button class:active={view.collected === 'cumulative'} aria-pressed={view.collected === 'cumulative'} on:click={() => setView('collected', 'cumulative')}>[cumul]</button>
        </div>
        <span class="ctrl-div">·</span>
        <div class="mode-toggle">
          <button class:active={chartRange.collected === '30d'} aria-pressed={chartRange.collected === '30d'} on:click={() => setChartRange('collected', '30d')}>[30d]</button>
          <button class:active={chartRange.collected === 'all'} aria-pressed={chartRange.collected === 'all'} on:click={() => setChartRange('collected', 'all')}>[all]</button>
        </div>
        <span class="ctrl-div">·</span>
        <span class="zoom-hint">drag to zoom</span>
        <button class="zoom-reset" on:click={() => resetZoom('collected')} disabled={!zoomed.collected}>[reset]</button>
      </div>
    </div>
    <p class="block-lede">
      Each daily or weekly bar starts with newly earned app-layer value allocated to the Base Layer: 100%
      of routable Base Collector inventory changes plus the configured Base Layer share of
      routable RUJI Trade and Other Core Apps inventory changes. Internal route transfers,
      conversions, and later settlements do not change the accrual date. This chart retains 100%
      through Aug 12, 2026 and two-thirds from Aug 13 onward; mixed cutover weeks are summed from
      their daily allocations. The separate P chart receives the remaining one-third.
      Source: {formatDataSource(inflowMeta?.source)}.
    </p>

    <div class="side-layout">
      <div class="chart-frame">
        <AppLayerChart bind:this={collectedChart} chartKey="collected" pick={collectedPick}
          view={view.collected} range={chartRange.collected} onZoom={(active) => markZoomed('collected', active)}
          loading={tcInflowsLoading} loadingText="loading Base Layer earnings backend" emptyText="no Base Layer earnings rows available"
          ariaLabel="Daily, weekly, and cumulative app-layer earnings retained for TC using the accrual-date split" />
      </div>

      <div class="side-panel amber-p">
        <div class="side-card">
          <span>cumulative earnings retained for tc</span>
          <strong>{tcInflowsLoading ? '—' : usd2.format(totalInflowUsd)}</strong>
          <small>{inflowMeta ? `${number2.format(inflowDayCount)} days measured · ${usd2.format(totalPolAccruedUsd)} accrued separately to POL` : 'earnings data pending'}</small>
        </div>
        {#if inflowDenomTotals.length}
          <p class="side-table-note">largest gross source asset flows before POL allocation · + received / − converted or paid</p>
          <div class="table-scroll side-table">
            <table>
              <thead>
                <tr>
                  <th>denom</th>
                  <th>amount</th>
                  <th>usd</th>
                </tr>
              </thead>
              <tbody>
                {#each inflowDenomTotals as row}
                  <tr>
                    <td class="mono ellipsis" title={row.denom}>{denomLabel(row.denom)}</td>
                    <td class="num">{signedNumber4.format(row.amount)}</td>
                    <td class="num accent-amber">{row.priced ? signedUsd2.format(row.usd) : 'unpriced'}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
        <p class="scope-note">
          {inflowMeta?.scope || 'Scan scope pending.'}
          {inflowMeta?.unpricedCoinCount ? ` ${number2.format(inflowMeta.unpricedCoinCount)} coins had no price history and are excluded from USD sums.` : ''}
        </p>
      </div>
    </div>
  </section>

  <!-- ============ 02 RESERVE SETTLEMENT ============ -->
  <section class="block" id="chart-paid">
    <div class="block-head">
      <div class="block-title">
        <span class="title-marker">▌</span>
        <h2>02 · tc reserve settlement</h2>
      </div>
      <div class="chart-controls green-t">
        <div class="mode-toggle">
          <button class:active={view.paid === 'bars'} aria-pressed={view.paid === 'bars'} on:click={() => setView('paid', 'bars')}>[bars]</button>
          <button class:active={view.paid === 'cumulative'} aria-pressed={view.paid === 'cumulative'} on:click={() => setView('paid', 'cumulative')}>[cumul]</button>
        </div>
        <span class="ctrl-div">·</span>
        <div class="mode-toggle">
          <button class:active={chartRange.paid === '30d'} aria-pressed={chartRange.paid === '30d'} on:click={() => setChartRange('paid', '30d')}>[30d]</button>
          <button class:active={chartRange.paid === 'all'} aria-pressed={chartRange.paid === 'all'} on:click={() => setChartRange('paid', 'all')}>[all]</button>
        </div>
        <span class="ctrl-div">·</span>
        <span class="zoom-hint">drag to zoom</span>
        <button class="zoom-reset" on:click={() => resetZoom('paid')} disabled={!zoomed.paid}>[reset]</button>
      </div>
    </div>
    <p class="block-lede">
      The Reserve destination only: final transfers from the Base Layer collector to the TC Reserve,
      valued as RUNE sent × the historical RUNE/USD rate at dispersal rather than current value.
      Since Aug 13, 2026 this is the two-thirds leg of the 2:1 destination split; the one-third POL
      leg is excluded and charted separately below. Range:
      {#if settlementFirstPaymentAt && settlementLatestPaymentAt}
        {formatWeekLabel(settlementFirstPaymentAt.slice(0, 10))} → {formatWeekLabel(settlementLatestPaymentAt.slice(0, 10))}.
      {:else}
        loading.
      {/if}
      Source in use: {reservePaymentSource} · {reservePaymentBackfillLabel}.
    </p>
    <div class="chart-frame">
      <AppLayerChart bind:this={paymentChart} chartKey="paid" pick={paidPick}
          view={view.paid} range={chartRange.paid} onZoom={(active) => markZoomed('paid', active)}
          loading={reservePaymentsLoading} loadingText="loading TC Reserve settlement stream" emptyText="no TC Reserve settlement rows available"
          ariaLabel="Daily, weekly, and cumulative TC Reserve settlements" />
    </div>
    {#if weeklyRows.length}
      <div class="reserve-price-basis">
        <span>price basis</span>
        <strong>{reservePriceBasis}</strong>
        <span>observed range</span>
        <strong>{reservePriceRange || '—'} RUNE/USD</strong>
        <span>latest week avg</span>
        <strong>{latestReservePrice ? `$${number4.format(latestReservePrice)}` : '—'} RUNE/USD</strong>
      </div>
      <details class="fold">
        <summary><span class="fold-marker">+</span> weekly breakdown table</summary>
        <div class="table-scroll reserve-weekly-table">
          <table>
            <thead>
              <tr>
                <th>week</th>
                <th>reserve deposits</th>
                <th>reserve rune</th>
                <th>avg rune/usd</th>
                <th>reserve usd</th>
                <th>cumulative reserve usd</th>
              </tr>
            </thead>
            <tbody>
              {#each settlementWeeklyRows as row}
                <tr>
                  <td class="mono">{formatWeekLabel(row.week_start)} → {formatWeekLabel(row.week_end)}</td>
                  <td class="num">{number2.format(row.payments || 0)}</td>
                  <td class="num">{number2.format(row.payment_rune || 0)}</td>
                  <td class="num">{row.rune_price_usd ? `$${number4.format(row.rune_price_usd)}` : '—'}</td>
                  <td class="num accent">{usd2.format(row.payment_usd || 0)}</td>
                  <td class="num accent">{usd2.format(row.cumulative_usd || 0)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </details>
    {/if}
  </section>

  <!-- ============ P POL CAPITAL ============ -->
  <section class="block" id="chart-pol">
    <div class="block-head">
      <div class="block-title">
        <span class="title-marker amber">▌</span>
        <h2>P · thorchain pol capital accrual</h2>
      </div>
      <div class="chart-controls amber-t">
        <div class="mode-toggle">
          <button class:active={view.pol === 'bars'} aria-pressed={view.pol === 'bars'} on:click={() => setView('pol', 'bars')}>[bars]</button>
          <button class:active={view.pol === 'cumulative'} aria-pressed={view.pol === 'cumulative'} on:click={() => setView('pol', 'cumulative')}>[cumul]</button>
        </div>
        <span class="ctrl-div">·</span>
        <div class="mode-toggle">
          <button class:active={chartRange.pol === '30d'} aria-pressed={chartRange.pol === '30d'} on:click={() => setChartRange('pol', '30d')}>[30d]</button>
          <button class:active={chartRange.pol === 'all'} aria-pressed={chartRange.pol === 'all'} on:click={() => setChartRange('pol', 'all')}>[all]</button>
        </div>
        <span class="ctrl-div">·</span>
        <span class="zoom-hint">drag to zoom</span>
        <button class="zoom-reset" on:click={() => resetZoom('pol')} disabled={!zoomed.pol}>[reset]</button>
      </div>
    </div>
    <p class="block-lede">
      The POL destination's accrued value: one-third of gross 01 earnings beginning with the Aug 13,
      2026 UTC daily bucket, assigned on the earnings date rather than the later transfer date. Mixed
      cutover weeks are aggregated from those daily allocations. Pre-cutover inventory transferred
      after the target change remains an observed settlement and is not recast as newly earned POL.
      POL accrual stays outside Σ; observed on-chain POL settlements remain summarized below.
    </p>
    <div class="chart-frame">
      <AppLayerChart bind:this={polPaymentChart} chartKey="pol" pick={polPick}
          view={view.pol} range={chartRange.pol} onZoom={(active) => markZoomed('pol', active)}
          loading={tcInflowsLoading} loadingText="loading POL accrual stream" emptyText="no POL accrual rows available"
          ariaLabel="Daily, weekly, and cumulative THORChain POL capital accrual" />
    </div>
    {#if polAccrualWeeklyRows.length}
      <div class="reserve-price-basis pol-price-basis">
        <span>POL accrued</span>
        <strong>{usd2.format(totalPolAccruedUsd)}</strong>
        <span>observed settled</span>
        <strong>{usd2.format(totalPolPaidUsd)} · {number2.format(totalPolPaidRune)} RUNE</strong>
        <span>observed transfers / coverage</span>
        <strong>{number2.format(polEventCount)} · {reservePaymentBackfillLabel}</strong>
      </div>
      <details class="fold">
        <summary><span class="fold-marker">+</span> weekly POL accrual + observed settlement table</summary>
        <div class="table-scroll reserve-weekly-table">
          <table>
            <thead>
              <tr>
                <th>week</th>
                <th>pol accrued</th>
                <th>cumulative accrued</th>
                <th>observed transfers</th>
                <th>observed rune</th>
                <th>observed settled usd</th>
              </tr>
            </thead>
            <tbody>
              {#each polAccrualWeeklyRows as row}
                <tr>
                  <td class="mono">{formatWeekLabel(row.week_start)} → {formatWeekLabel(row.week_end)}</td>
                  <td class="num accent-amber">{usd2.format(row.pol_accrued_usd || 0)}</td>
                  <td class="num accent-amber">{usd2.format(row.cumulative_pol_accrued_usd || 0)}</td>
                  <td class="num">{number2.format(row.observed_pol_payments || 0)}</td>
                  <td class="num">{number2.format(row.observed_pol_rune || 0)}</td>
                  <td class="num">{usd2.format(row.observed_pol_usd || 0)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </details>
    {/if}
  </section>

  <!-- ============ 03 GENERATED ============ -->
  <section class="block" id="chart-generated">
    <div class="block-head">
      <div class="block-title">
        <span class="title-marker blue">▌</span>
        <h2>03 · tc liquidity fees generated by app activity</h2>
      </div>
      <div class="chart-controls blue-t">
        <div class="mode-toggle">
          <button class:active={view.generated === 'bars'} aria-pressed={view.generated === 'bars'} on:click={() => setView('generated', 'bars')}>[bars]</button>
          <button class:active={view.generated === 'cumulative'} aria-pressed={view.generated === 'cumulative'} on:click={() => setView('generated', 'cumulative')}>[cumul]</button>
        </div>
        <span class="ctrl-div">·</span>
        <div class="mode-toggle">
          <button class:active={chartRange.generated === '30d'} aria-pressed={chartRange.generated === '30d'} on:click={() => setChartRange('generated', '30d')}>[30d]</button>
          <button class:active={chartRange.generated === 'all'} aria-pressed={chartRange.generated === 'all'} on:click={() => setChartRange('generated', 'all')}>[all]</button>
        </div>
        <span class="ctrl-div">·</span>
        <span class="zoom-hint">drag to zoom</span>
        <button class="zoom-reset" on:click={() => resetZoom('generated')} disabled={!zoomed.generated}>[reset]</button>
      </div>
    </div>
    <p class="block-lede">
      THORChain liquidity fees attributed to Rujira contract activity. These fees flow into
      THORChain System Income rather than the Reserve or POL Fund, and are counted in Σ realized
      value to TC alongside Reserve settlement. POL capital remains a separate track. Source:
      {generatedFeeSource} · {generatedFeeBackfillLabel}. Scan scope:
      {generatedFeeScope}
    </p>
    {#if generatedFeeMeta?.priceBasis}
      <p class="scope-note">
        {generatedFeeMeta.priceBasis}
        {#if generatedFeeMeta.provisionalPriceHours}
          Open hours use provisional prices until Midgard confirms them.
        {/if}
        {#if generatedFeeMeta.pendingPriceHours}
          {number2.format(generatedFeeMeta.pendingPriceHours)} UTC hours awaiting prices. Prior valuations remain visible during conversion.
        {/if}
      </p>
    {/if}
    {#if generatedFeePricingNote}<TerminalAlert tone="warn">{generatedFeePricingNote}</TerminalAlert>{/if}
    {#if generatedFeeTrackedContracts.length}
      <p class="scope-note">
        Tracking:
        {#each generatedFeeTrackedContracts as contract, index}
          {#if index > 0} · {/if}
          <a href={`${THORCHAIN_NET_BASE}/address/${contract.address}`} target="_blank" rel="noopener noreferrer" title={contract.address}>{contract.label}</a>
          {#if contract.headCatchup?.error}
            (updates retrying)
          {:else if !contract.backfillComplete || !contract.headCatchup?.complete}
            (history syncing)
          {:else if contract.unpricedEventCount > 0}
            ({number2.format(contract.unpricedEventCount)} fee events unpriced)
          {:else if !contract.feesReady}
            (fees processing)
          {/if}
        {/each}
      </p>
    {/if}

    <div class="side-layout">
      <div class="chart-frame">
        <AppLayerChart bind:this={generatedFeesChart} chartKey="generated" pick={generatedPick}
          view={view.generated} range={chartRange.generated} onZoom={(active) => markZoomed('generated', active)}
          loading={generatedFeesLoading} loadingText="loading generated-fee scan" emptyText="no generated-fee rows available"
          ariaLabel="Generated base-layer liquidity fees" />
      </div>

      <div class="side-panel blue-p">
        <div class="side-card">
          <span>generated fees</span>
          <strong>{generatedFeeUsdLabel}</strong>
          <small>{number4.format(totalGeneratedFeeRune)} RUNE · {number2.format(generatedFeeMeta?.matchedSwapFeeEventCount || 0)} swap events</small>
          {#if generatedFeeUnpricedCount}<small>{number4.format(generatedFeeUnpricedRune)} RUNE unpriced · {number2.format(generatedFeeUnpricedCount)} events</small>{/if}
        </div>
        {#if topGeneratedFeeRoutes.length}
          <div class="table-scroll side-table">
            <table>
              <thead>
                <tr>
                  <th>route</th>
                  <th>events</th>
                  <th>fee usd</th>
                </tr>
              </thead>
              <tbody>
                {#each topGeneratedFeeRoutes as route}
                  <tr>
                    <td class="mono ellipsis" title={route.source_contract || route.source_denom || route.classification}>
                      {route.source_label || route.source_denom || route.classification}
                    </td>
                    <td class="num">{number2.format(route.swap_events || 0)}</td>
                    <td class="num accent-blue">
                      {feeUsdLabel(route.liquidity_fee_usd, route.priced_fee_usd, route.unpriced_events)}
                      {#if route.unpriced_events}<small>{number4.format(route.unpriced_fee_rune)} RUNE unpriced</small>{/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
        <p class="scope-note">{generatedFeeMeta?.caveat || 'Generated-fee scan is being prepared.'}</p>
      </div>
    </div>
  </section>

  <!-- ============ LIVE CONTEXT ============ -->
  <section class="block">
    <div class="block-head">
      <div class="block-title">
        <span class="title-marker">▌</span>
        <h2>live collector routing</h2>
      </div>
      <div class="block-meta">
        {#if lastLiveRefresh}
          [refresh {formatDateTime(lastLiveRefresh)}]
        {:else}
          [pending refresh]
        {/if}
      </div>
    </div>
    <p class="block-lede">
      Live <span class="inline-code">rujira-revenue</span> configuration. Percentages are address
      allocations for eligible target denoms; conversion queues are balances that still need a
      configured action before they can move.
    </p>
    <div class="table-scroll">
      <table class="routing-table">
        <thead>
          <tr>
            <th>collector</th>
            <th>code</th>
            <th>eligible</th>
            <th>conversion queue</th>
            <th>targets</th>
          </tr>
        </thead>
        <tbody>
          {#each collectors as collector}
            <tr>
              <td>
                <a
                  class="table-link"
                  href={addressUrl(collector.address)}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={collector.address}
                >{collector.name}</a>
              </td>
              <td class="num">{latestCodeIds[collector.key]}</td>
              <td class="num">{collectorInventories[collector.key]?.available ? inventoryDisplay(collectorInventories[collector.key].eligible) : '—'}</td>
              <td class="num">{collectorInventories[collector.key]?.available ? inventoryDisplay(collectorInventories[collector.key].conversion) : '—'}</td>
              <td class="mono targets-cell">{targetSummary(targetMap[collector.key])}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>

  <div class="split">
    <article class="block">
      <div class="block-head">
        <div class="block-title">
          <span class="title-marker">▌</span>
          <h2>base collector inventory</h2>
        </div>
        <div class="block-meta">[{topBalances.length} denoms]</div>
      </div>
      <p class="block-lede">Current Base collector balances. USD is estimated from available RUNE, pool, and stable prices; a balance is not automatically ready for Reserve/POL settlement.</p>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>denom</th>
              <th>amount</th>
              <th>est. usd</th>
            </tr>
          </thead>
          <tbody>
            {#each topBalances as balance}
              <tr>
                <td class="mono ellipsis" title={balance.denom}>{balance.denom}</td>
                <td class="num">{balance.amountDisplay}</td>
                <td class="num accent">{balance.usdValue ? usd2.format(balance.usdValue) : '—'}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </article>

    <article class="block">
      <div class="block-head">
        <div class="block-title">
          <span class="title-marker">▌</span>
          <h2>latest base settlements</h2>
        </div>
        <div class="block-meta">[{recentEvents.length} events]</div>
      </div>
      <p class="block-lede">Most recent observed Reserve deposits and POL transfers, priced at the historical RUNE/USD rate for the dispersal date.</p>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>time</th>
              <th>destination</th>
              <th>event</th>
              <th>rune</th>
              <th>usd sent</th>
            </tr>
          </thead>
          <tbody>
            {#each recentEvents as event}
              <tr>
                <td class="mono">{formatDateTime(event.date)}</td>
                <td>
                  <a class="table-link" href={addressUrl(event.recipient || RESERVE_MODULE)} target="_blank" rel="noopener noreferrer" title={event.recipient || RESERVE_MODULE}>
                    {event.paymentType === 'pol' ? 'POL Fund' : 'TC Reserve'}
                  </a>
                </td>
                <td class="num">
                  {#if event.id}
                    <a class="table-link" href={txUrl(event.id)} target="_blank" rel="noopener noreferrer" title={event.id}>
                      {formatTxId(event.id)}
                    </a>
                  {:else}
                    <span class="mono">block {number2.format(event.height || 0)}</span>
                  {/if}
                </td>
                <td class="num accent">{number4.format(event.amountRune)}</td>
                <td class="num accent">{event.amountUsd ? usd2.format(event.amountUsd) : '—'}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </article>
  </div>

  <!-- ============ ARCHIVE ============ -->
  <section class="block archive-block">
    <details class="fold">
      <summary>
        <span class="fold-marker">+</span> archive — version path, contract history &amp; similar contracts
      </summary>

      <div class="archive-body">
        <div class="archive-section">
          <h3 class="archive-title">version path</h3>
          <ol class="timeline">
            {#each versionTimeline as item, index}
              <li>
                <div class="t-idx">{String(index + 1).padStart(2, '0')}</div>
                <div class="t-rail">
                  <span class="t-node"></span>
                  {#if index < versionTimeline.length - 1}<span class="t-line"></span>{/if}
                </div>
                <div class="t-body">
                  <span class="t-date">{item.date.includes('T') ? formatDateTime(item.date) : item.date}</span>
                  <strong class="t-collector">{item.collector}</strong>
                  <b class="t-event">{item.event}</b>
                  <p class="t-flow">{item.flow}</p>
                </div>
              </li>
            {/each}
          </ol>
        </div>

        <div class="split">
          <div class="archive-section">
            <h3 class="archive-title">contract history</h3>
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>collector</th>
                    <th>history</th>
                  </tr>
                </thead>
                <tbody>
                  {#each collectors as collector}
                    <tr>
                      <td>
                        <a
                          class="table-link"
                          href={addressUrl(collector.address)}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={collector.address}
                        >{collector.name}</a>
                      </td>
                      <td class="mono">{historyLabels[collector.key]}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>

          <div class="archive-section">
            <h3 class="archive-title">similar contracts</h3>
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>label</th>
                    <th>code</th>
                    <th>target</th>
                  </tr>
                </thead>
                <tbody>
                  {#each similarContracts as contract}
                    <tr>
                      <td>
                        <a
                          class="table-link"
                          href={addressUrl(contract.address)}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={contract.address}
                        >{contract.label}</a>
                      </td>
                      <td class="num">{contract.codeId}</td>
                      <td>{contract.target}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </details>
  </section>

  <footer class="foot">
    <div class="foot-line">
      <span class="foot-tag">artifacts</span>
      <span>{meta?.generatedAt ? formatDateTime(meta.generatedAt) : 'loading'}</span>
    </div>
    <div class="foot-line">
      <span class="foot-tag">path</span>
      <span class="mono">
        apps → collectors →
        <a href={addressUrl(BASE_LAYER_COLLECTOR)} target="_blank" rel="noopener noreferrer">Base Layer Collector</a>
        → <a href={addressUrl(RESERVE_MODULE)} target="_blank" rel="noopener noreferrer">TC Reserve</a>
        + <a href={addressUrl(THORCHAIN_POL_FUND)} target="_blank" rel="noopener noreferrer">THORChain POL Fund</a>
        (2:1 since Aug 13, 2026)
      </span>
    </div>
  </footer>
</section>

<style>
  .terminal {
    width: min(1380px, calc(100% - 24px));
    margin: 0 auto;
    padding: 24px 0 56px;
    color: var(--term-text-body, #d2d2d2);
    font-family: 'DM Sans', -apple-system, sans-serif;
    font-size: 13px;
    line-height: 1.5;
    scroll-behavior: smooth;
  }

  .terminal h1,
  .terminal h2,
  .terminal h3,
  .terminal p,
  .terminal strong,
  .terminal b,
  .terminal small {
    margin: 0;
  }

  /* ========== HEAD ========== */

  .head {
    margin-bottom: 22px;
  }

  .head-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-4, #949494);
    margin-bottom: 14px;
  }

  .head-left {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }

  .prompt {
    color: #00cc66;
    font-weight: 700;
  }

  .cmd {
    color: var(--term-text-body, #d2d2d2);
    font-weight: 600;
  }

  .arg {
    color: var(--term-text-3, #a3a3a3);
  }

  .head-right {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
  }

  .status {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    text-transform: uppercase;
    letter-spacing: 0.1em;
    color: var(--term-text-3, #a3a3a3);
  }

  .status-pill {
    border: 1px solid #1a1a1a;
    border-radius: 999px;
    padding: 2px 8px;
    font-size: 10px;
  }

  .model-asof.warn {
    color: #d4a017;
  }

  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #444;
  }

  .dot.ok {
    background: #00cc66;
    box-shadow: 0 0 6px rgba(0, 204, 102, 0.4);
    animation: pulse-dot 2s infinite;
  }

  .dot.static-dot.ok {
    animation: none;
    box-shadow: none;
  }

  .dot.warn {
    background: #d4a017;
    box-shadow: 0 0 6px rgba(212, 160, 23, 0.4);
  }

  @keyframes pulse-dot {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.45; }
  }

  .sep {
    color: var(--term-text-7, #787878);
  }

  .refresh {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    background: transparent;
    border: 1px solid #1a1a1a;
    padding: 5px 10px;
    color: var(--term-text-3, #a3a3a3);
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    cursor: pointer;
    transition: all 0.15s;
    text-transform: lowercase;
  }

  .refresh:hover:not(:disabled) {
    border-color: #00cc66;
    color: #00cc66;
  }

  .refresh:disabled {
    opacity: 0.5;
    cursor: wait;
  }

  .bracket {
    color: var(--term-text-7, #787878);
  }

  .key {
    color: #00cc66;
    font-weight: 700;
  }

  .title {
    font-family: 'JetBrains Mono', monospace;
    font-size: 30px;
    font-weight: 800;
    color: var(--term-text, #f5f5f5);
    letter-spacing: 0.06em;
    line-height: 1.1;
    margin-bottom: 10px;
  }

  .title .arrow {
    color: #00cc66;
    margin: 0 4px;
  }

  .cursor {
    color: #00cc66;
    animation: blink 1s steps(1) infinite;
    margin-left: 4px;
  }

  @keyframes blink {
    0%, 50% { opacity: 1; }
    50.01%, 100% { opacity: 0; }
  }

  .lede {
    color: var(--term-text-2, #b8b8b8);
    font-size: 13px;
    max-width: 880px;
  }

  .lede b {
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .k-collected {
    color: #d4a017;
  }

  .k-paid {
    color: #00cc66;
  }

  .k-pol {
    color: #d4a017;
  }

  .k-generated {
    color: #44a0ff;
  }

  .k-benefit {
    color: #1fd9a6;
  }

  .rule {
    height: 1px;
    background: linear-gradient(
      90deg,
      #00cc66 0%,
      #1a1a1a 14%,
      #1a1a1a 100%
    );
    margin-top: 16px;
  }

  /* ========== ALERTS ========== */

  .alerts {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-bottom: 16px;
  }

  /* ========== SPOT ESTIMATE LIVE PREVIEW ========== */

  .spot-preview-banner {
    background: #0a0a0a;
    border: 1px solid rgba(212, 160, 23, 0.45);
    border-left: 2px solid #d4a017;
    padding: 12px 16px;
    margin-bottom: 16px;
    font-family: 'JetBrains Mono', monospace;
  }

  .spot-preview-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 10px;
  }

  .spot-preview-title {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .spot-preview-label {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: #d4a017;
  }

  .spot-preview-meta {
    font-size: 11px;
    color: var(--term-text-3, #a3a3a3);
    letter-spacing: 0.04em;
  }

  .spot-preview-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .spot-preview-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 12px;
    padding: 6px 8px;
    background: #060606;
    border: 1px solid #1a1a1a;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }

  .spot-kind {
    display: inline-block;
    padding: 1px 6px;
    border: 1px solid rgba(212, 160, 23, 0.45);
    color: #d4a017;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .spot-kind.fee {
    border-color: rgba(68, 160, 255, 0.5);
    color: #44a0ff;
  }

  .spot-detail {
    color: var(--term-text-body, #d2d2d2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .spot-rune {
    color: var(--term-text, #f5f5f5);
    font-weight: 600;
    text-align: right;
  }

  .spot-usd {
    color: #d4a017;
    font-weight: 700;
    text-align: right;
    min-width: 96px;
  }

  .spot-usd.pending {
    color: var(--term-text-3, #a3a3a3);
    letter-spacing: 0.06em;
  }

  /* ========== FLOW MAP ========== */

  .flowmap-block {
    padding-bottom: 18px;
  }

  .fmap {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 44px minmax(0, 1.05fr) 72px minmax(0, 1.25fr) 72px minmax(0, 1.15fr);
    grid-template-areas:
      'apps p1 cols p2 base p3 reserve'
      '.    .  pv   .  .    .  .'
      '.    .  stak .  .    .  .'
      'chan chan chan chan chan chan chan';
    align-items: stretch;
    row-gap: 0;
  }

  .fnode {
    border: 1px solid #1a1a1a;
    background: #0d0d0d;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
    text-decoration: none;
    color: inherit;
  }

  .fdestinations {
    display: grid;
    grid-template-rows: repeat(2, minmax(0, 1fr));
    gap: 8px;
    min-width: 0;
  }

  .fnode.faded {
    opacity: 0.82;
    border-style: dashed;
  }

  .fnode.amber {
    border-color: rgba(212, 160, 23, 0.5);
    background: linear-gradient(180deg, rgba(212, 160, 23, 0.07) 0%, #0a0a0a 65%);
  }

  .fnode.green {
    border-color: rgba(0, 204, 102, 0.5);
    background: linear-gradient(180deg, rgba(0, 204, 102, 0.07) 0%, #0a0a0a 65%);
  }

  .fnode.blue {
    border-color: rgba(68, 160, 255, 0.5);
    background: linear-gradient(180deg, rgba(68, 160, 255, 0.07) 0%, #0a0a0a 65%);
  }

  .fnode.stage {
    cursor: pointer;
    transition: box-shadow 0.15s, transform 0.15s;
  }

  .fnode.stage:hover {
    transform: translateY(-1px);
  }

  .fnode.amber.stage:hover {
    box-shadow: 0 0 16px rgba(212, 160, 23, 0.18);
  }

  .fnode.green.stage:hover {
    box-shadow: 0 0 16px rgba(0, 204, 102, 0.18);
  }

  .fnode.blue.stage:hover {
    box-shadow: 0 0 16px rgba(68, 160, 255, 0.18);
  }

  .fnode-kicker {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    font-weight: 700;
    color: var(--term-text-4, #949494);
    text-transform: uppercase;
    letter-spacing: 0.16em;
  }

  .fnode-kicker i {
    font-style: normal;
    padding: 0 4px;
    margin-right: 5px;
    border: 1px solid #2a2a2a;
    color: var(--term-text-3, #a3a3a3);
  }

  .fnode.amber .fnode-kicker,
  .fnode.amber .fnode-kicker i {
    color: #d4a017;
    border-color: rgba(212, 160, 23, 0.5);
  }

  .fnode.green .fnode-kicker,
  .fnode.green .fnode-kicker i {
    color: #00cc66;
    border-color: rgba(0, 204, 102, 0.5);
  }

  .fnode.blue .fnode-kicker,
  .fnode.blue .fnode-kicker i {
    color: #44a0ff;
    border-color: rgba(68, 160, 255, 0.5);
  }

  .fnode-name {
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    font-weight: 700;
    color: var(--term-text-body, #e8e8e8);
  }

  .fnode-fig {
    font-family: 'JetBrains Mono', monospace;
    font-size: 19px;
    font-weight: 800;
    line-height: 1.1;
    overflow-wrap: anywhere;
  }

  .fnode.amber .fnode-fig {
    color: #d4a017;
  }

  .fnode.green .fnode-fig {
    color: #00cc66;
  }

  .fnode.blue .fnode-fig {
    color: #44a0ff;
  }

  .fnode-fig.neutral {
    color: var(--term-text-2, #d8d8d8);
    font-size: 15px;
  }

  .fnode-sub {
    font-size: 13px;
    color: var(--term-text-3, #a3a3a3);
    line-height: 1.45;
  }

  .fpipe {
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    gap: 3px;
    padding: 0 5px;
    min-width: 0;
  }

  .fpipe-tag {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    font-weight: 700;
    color: var(--term-text-4, #949494);
    text-transform: uppercase;
    letter-spacing: 0.08em;
    text-align: center;
    line-height: 1.3;
  }

  .fpipe.amber .fpipe-tag {
    color: #d4a017;
  }

  .fpipe.green .fpipe-tag {
    color: #00cc66;
  }

  .fpipe-line {
    width: 100%;
    height: 2px;
    background: repeating-linear-gradient(90deg, currentColor 0 7px, transparent 7px 14px);
    animation: dashflow 0.9s linear infinite;
    opacity: 0.65;
  }

  .fpipe,
  .fpipe-v {
    color: var(--term-text-7, #787878);
  }

  .fpipe.amber {
    color: rgba(212, 160, 23, 0.75);
  }

  .fpipe.green {
    color: rgba(0, 204, 102, 0.75);
  }

  .fpipe-arrow {
    align-self: flex-end;
    margin-top: -11px;
    font-size: 10px;
    line-height: 1;
    color: currentColor;
  }

  @keyframes dashflow {
    to { background-position: 14px 0; }
  }

  .fpipe-v {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    padding: 2px 0;
  }

  .fpipe-v .fpipe-tag {
    color: var(--term-text-4, #949494);
  }

  .fpipe-line-v {
    width: 2px;
    flex: 1;
    min-height: 22px;
    background: repeating-linear-gradient(180deg, currentColor 0 7px, transparent 7px 14px);
    animation: dashflow-v 0.9s linear infinite;
    opacity: 0.65;
  }

  @keyframes dashflow-v {
    to { background-position: 0 14px; }
  }

  .fpipe-v .fpipe-arrow {
    align-self: center;
    margin-top: -2px;
  }

  .fchannel {
    margin-top: 14px;
    padding-top: 12px;
    border-top: 1px dashed #1a1a1a;
    display: grid;
    grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr);
    gap: 14px;
    align-items: center;
  }

  .fchannel-rail {
    display: flex;
    align-items: center;
    gap: 10px;
    color: rgba(68, 160, 255, 0.7);
    min-width: 0;
  }

  .fchannel-note {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: #77aadd;
    flex-shrink: 1;
  }

  .fchannel-rail .fpipe-line {
    flex: 1;
    min-width: 40px;
  }

  .fchannel-rail .fpipe-arrow {
    align-self: center;
    margin-top: 0;
  }

  .flow-legend {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 8px;
    margin-top: 14px;
    padding: 9px 12px;
    background: #080808;
    border: 1px solid #111;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-3, #a3a3a3);
  }

  .flow-legend b {
    font-weight: 700;
  }

  .legend-arrow {
    color: var(--term-text-7, #787878);
  }

  .legend-sep {
    color: var(--term-text-7, #787878);
  }

  /* ========== TOTAL BENEFIT ========== */

  .benefit-hero {
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr);
    gap: 1px;
    border: 1px solid rgba(31, 217, 166, 0.35);
    background: #1a1a1a;
    margin-bottom: 18px;
  }

  .benefit-hero-main {
    background: linear-gradient(135deg, rgba(31, 217, 166, 0.09) 0%, #0a0a0a 58%);
    padding: 16px 20px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-height: 118px;
  }

  .benefit-hero-sigma {
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    font-weight: 800;
    color: #1fd9a6;
  }

  .benefit-hero-value {
    font-family: 'JetBrains Mono', monospace;
    font-size: 30px;
    font-weight: 800;
    color: #7ff0d0;
    letter-spacing: -0.01em;
    line-height: 1.05;
    margin-top: auto;
    text-shadow: 0 0 22px rgba(31, 217, 166, 0.22);
    overflow-wrap: anywhere;
  }

  .benefit-hero-split {
    display: grid;
    grid-template-rows: repeat(3, 1fr);
    gap: 1px;
    background: #1a1a1a;
  }

  .benefit-hero-leg {
    background: #0a0a0a;
    padding: 10px 16px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 2px;
  }

  .benefit-hero-leg span {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-3, #a3a3a3);
    text-transform: uppercase;
    letter-spacing: 0.12em;
  }

  .benefit-hero-leg strong {
    font-family: 'JetBrains Mono', monospace;
    font-size: 17px;
    font-weight: 800;
    line-height: 1.1;
  }

  .benefit-hero-leg small {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-4, #949494);
  }

  .benefit-hero-leg.green {
    border-left: 2px solid #00cc66;
  }

  .benefit-hero-leg.green strong {
    color: #00cc66;
  }

  .benefit-hero-leg.amber {
    border-left: 2px solid #d4a017;
  }

  .benefit-hero-leg.amber strong {
    color: #d4a017;
  }

  .benefit-hero-leg.amber.separate {
    border-top: 1px dashed rgba(212, 160, 23, 0.35);
    background: #080808;
  }

  .benefit-hero-leg.blue {
    border-left: 2px solid #44a0ff;
  }

  .benefit-hero-leg.blue strong {
    color: #44a0ff;
  }

  /* ========== METRIC GRID ========== */

  .metric-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 1px;
    border: 1px solid #1a1a1a;
    background: #1a1a1a;
    margin-bottom: 18px;
  }

  .metric {
    padding: 16px 18px;
    background: #0a0a0a;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-height: 116px;
    transition: background 0.15s;
  }

  .metric:hover {
    background: #0d0d0d;
  }

  .metric-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
  }

  .metric-idx {
    color: #00cc66;
    font-weight: 700;
  }

  .metric-idx.amber-i {
    color: #d4a017;
  }

  .metric-idx.pol-i {
    color: #d4a017;
  }

  .metric-idx.blue-i {
    color: #44a0ff;
  }

  .metric-label {
    color: var(--term-text-3, #a3a3a3);
    text-transform: uppercase;
    letter-spacing: 0.12em;
    font-weight: 600;
  }

  .metric-value {
    font-family: 'JetBrains Mono', monospace;
    font-size: 24px;
    font-weight: 800;
    color: var(--term-text, #f5f5f5);
    letter-spacing: -0.01em;
    line-height: 1.1;
    overflow-wrap: anywhere;
    margin-top: auto;
  }

  .metric-foot {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-4, #949494);
  }

  /* ========== BLOCK ========== */

  .block {
    border: 1px solid #1a1a1a;
    background: #0a0a0a;
    padding: 18px 20px 22px;
    margin-bottom: 14px;
    scroll-margin-top: 16px;
  }

  .block-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 14px;
    padding-bottom: 10px;
    border-bottom: 1px solid #141414;
    margin-bottom: 12px;
  }

  .block-title {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .title-marker {
    color: #00cc66;
    font-size: 16px;
    line-height: 1;
  }

  .title-marker.blue {
    color: #44a0ff;
  }

  .title-marker.amber {
    color: #d4a017;
  }

  .block h2 {
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    font-weight: 700;
    color: #d8d8d8;
    text-transform: uppercase;
    letter-spacing: 0.08em;
  }

  .block-meta {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-4, #949494);
    text-transform: uppercase;
    letter-spacing: 0.08em;
    flex-shrink: 0;
  }

  .block-lede {
    color: var(--term-text-2, #b8b8b8);
    font-size: 13px;
    margin-bottom: 16px;
    line-height: 1.5;
  }

  .inline-code {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    padding: 1px 5px;
    background: #111;
    color: #00cc66;
    border: 1px solid #1a1a1a;
  }

  /* ========== MODE TOGGLE ========== */

  .chart-controls {
    display: flex;
    max-width: 100%;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    flex-wrap: wrap;
  }

  .ctrl-div {
    color: var(--term-text-7, #787878);
    font-size: 10px;
  }

  .mode-toggle {
    display: flex;
    gap: 4px;
    flex-shrink: 0;
  }

  .mode-toggle button {
    background: transparent;
    border: none;
    padding: 2px 4px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-4, #949494);
    cursor: pointer;
    letter-spacing: 0.04em;
    transition: color 0.15s;
  }

  .mode-toggle button:hover {
    color: var(--term-text-4, #bcbcbc);
  }

  .amber-t button.active {
    color: #d4a017;
    font-weight: 700;
  }

  .green-t button.active {
    color: #00cc66;
    font-weight: 700;
  }

  .blue-t button.active {
    color: #44a0ff;
    font-weight: 700;
  }

  .zoom-hint {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-4, #949494);
    letter-spacing: 0.04em;
    white-space: nowrap;
  }

  .zoom-reset {
    background: transparent;
    border: none;
    padding: 2px 4px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-3, #a3a3a3);
    cursor: pointer;
    letter-spacing: 0.04em;
    transition: color 0.15s;
  }

  .zoom-reset:hover:not(:disabled) {
    color: var(--term-text-body, #e8e8e8);
  }

  .zoom-reset:disabled {
    color: var(--term-text-7, #787878);
    cursor: default;
  }

  /* ========== CHART ========== */

  .chart-frame {
    height: auto;
    --app-plot-height: 310px;
    background: #080808;
    border: 1px solid #111;
    padding: 12px;
  }

  .reserve-price-basis {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 6px 12px;
    margin-top: 12px;
    padding: 10px 12px;
    background: #080808;
    border: 1px solid #111;
    font-family: 'JetBrains Mono', monospace;
  }

  .reserve-price-basis span {
    color: var(--term-text-4, #949494);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }

  .reserve-price-basis strong {
    color: var(--term-text-2, #d8d8d8);
    font-size: 11px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .pol-price-basis {
    border-left: 2px solid #d4a017;
  }

  .reserve-weekly-table {
    margin-top: 12px;
  }

  .reserve-weekly-table table {
    min-width: 760px;
  }

  /* ========== SIDE LAYOUT ========== */

  .side-layout {
    display: grid;
    grid-template-columns: minmax(0, 1.45fr) minmax(300px, 0.8fr);
    gap: 14px;
    align-items: stretch;
  }

  .side-layout > *,
  .split > * {
    min-width: 0;
  }

  .side-layout .chart-frame {
    --app-plot-height: 330px;
  }

  .side-panel {
    display: flex;
    flex-direction: column;
    gap: 10px;
    align-content: start;
    min-width: 0;
  }

  .side-card {
    background: #080808;
    border: 1px solid #141414;
    padding: 12px 14px;
  }

  .amber-p .side-card {
    border-left: 2px solid #d4a017;
  }

  .blue-p .side-card {
    border-left: 2px solid #44a0ff;
  }

  .side-card span {
    display: block;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-4, #949494);
    text-transform: uppercase;
    letter-spacing: 0.12em;
    margin-bottom: 8px;
  }

  .side-card strong {
    display: block;
    font-family: 'JetBrains Mono', monospace;
    font-size: 18px;
    color: var(--term-text, #f5f5f5);
    font-weight: 800;
    line-height: 1.1;
    overflow-wrap: anywhere;
  }

  .side-card small {
    display: block;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-3, #a3a3a3);
    margin-top: 7px;
  }

  .side-table {
    overflow-x: hidden;
  }

  .side-table-note {
    margin: 0;
    color: var(--term-text-4, #949494);
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    line-height: 1.5;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .side-table table {
    min-width: 0;
    table-layout: fixed;
  }

  .side-table th,
  .side-table td {
    padding-left: 6px;
    padding-right: 6px;
  }

  .side-table th:first-child,
  .side-table td:first-child {
    width: 42%;
  }

  .scope-note {
    margin: 0;
    color: var(--term-text-3, #a3a3a3);
    font-size: 13px;
    line-height: 1.45;
    border-top: 1px dashed #1a1a1a;
    padding-top: 10px;
  }

  /* ========== FOLD ========== */

  .fold {
    margin-top: 12px;
  }

  .fold summary {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-3, #a3a3a3);
    text-transform: uppercase;
    letter-spacing: 0.1em;
    cursor: pointer;
    padding: 8px 10px;
    border: 1px dashed #1a1a1a;
    background: #080808;
    list-style: none;
    transition: color 0.15s, border-color 0.15s;
    user-select: none;
  }

  .fold summary::-webkit-details-marker {
    display: none;
  }

  .fold summary:hover {
    color: var(--term-text-2, #d8d8d8);
    border-color: #2a2a2a;
  }

  .fold-marker {
    color: #00cc66;
    font-weight: 700;
    margin-right: 6px;
  }

  .fold[open] .fold-marker {
    color: #d4a017;
  }

  .fold[open] summary {
    border-bottom-style: solid;
    margin-bottom: 12px;
  }

  .archive-block {
    padding-bottom: 16px;
  }

  .archive-block .fold {
    margin-top: 0;
  }

  .archive-body {
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  .archive-section {
    min-width: 0;
  }

  .archive-title {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    font-weight: 700;
    color: var(--term-text-4, #bcbcbc);
    text-transform: uppercase;
    letter-spacing: 0.1em;
    margin-bottom: 10px;
    padding-bottom: 6px;
    border-bottom: 1px dashed #1a1a1a;
  }

  /* ========== SPLIT ========== */

  .split {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
    margin-bottom: 14px;
  }

  .archive-body .split {
    margin-bottom: 0;
  }

  /* ========== TABLES ========== */

  .table-scroll {
    overflow-x: auto;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    min-width: 480px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
  }

  th,
  td {
    padding: 8px 8px;
    text-align: left;
    vertical-align: top;
    border-bottom: 1px solid #111;
  }

  th {
    color: var(--term-text-4, #949494);
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.14em;
    border-bottom: 1px solid #1a1a1a;
    background: #0a0a0a;
    position: sticky;
    top: 0;
  }

  td {
    color: var(--term-text-2, #d8d8d8);
  }

  td.mono {
    color: var(--term-text-2, #b8b8b8);
  }

  td.num,
  td:nth-child(n + 2),
  th:nth-child(n + 2) {
    text-align: right;
  }

  td.accent {
    color: #00cc66;
  }

  td.accent-blue {
    color: #44a0ff;
  }

  td.accent-amber {
    color: #d4a017;
  }

  .table-link {
    color: var(--term-text-2, #d8d8d8);
    border-bottom: 1px dotted #2a2a2a;
    text-decoration: none;
    transition: color 0.15s;
  }

  .table-link:hover {
    color: #00cc66;
  }

  td.ellipsis {
    max-width: 320px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  tbody tr:hover {
    background: #0d0d0d;
  }

  tbody tr:hover td.accent {
    color: #2ee080;
  }

  .routing-table td.targets-cell {
    text-align: left;
    font-size: 11px;
    color: var(--term-text-2, #b8b8b8);
    max-width: 380px;
  }

  .routing-table th:last-child {
    text-align: left;
  }

  /* ========== TIMELINE ========== */

  .timeline {
    list-style: none;
    padding: 0;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0;
  }

  .timeline li {
    display: grid;
    grid-template-columns: 30px 18px 1fr;
    gap: 10px;
    padding: 12px 0;
    border-bottom: 1px dashed #141414;
  }

  .timeline li:last-child {
    border-bottom: none;
  }

  .t-idx {
    font-family: 'JetBrains Mono', monospace;
    font-size: 10px;
    color: var(--term-text-4, #949494);
    padding-top: 4px;
    font-weight: 700;
  }

  .t-rail {
    position: relative;
    display: flex;
    justify-content: center;
  }

  .t-node {
    width: 8px;
    height: 8px;
    border: 1px solid #00cc66;
    background: #050505;
    margin-top: 5px;
    flex-shrink: 0;
    z-index: 1;
  }

  .t-line {
    position: absolute;
    top: 13px;
    bottom: -12px;
    width: 1px;
    background: #1a1a1a;
  }

  .t-body {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  .t-date {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: #00cc66;
    text-transform: uppercase;
    letter-spacing: 0.1em;
  }

  .t-collector {
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    color: var(--term-text-body, #e8e8e8);
    font-weight: 700;
  }

  .t-event {
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: #d4a017;
    font-weight: 600;
  }

  .t-flow {
    color: var(--term-text-2, #b8b8b8);
    font-size: 13px;
    margin-top: 2px;
    line-height: 1.45;
  }

  /* ========== FOOT ========== */

  .foot {
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding-top: 16px;
    margin-top: 16px;
    border-top: 1px solid #1a1a1a;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--term-text-4, #949494);
  }

  .foot-line {
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .foot-tag {
    color: var(--term-text-7, #787878);
    text-transform: uppercase;
    letter-spacing: 0.14em;
  }

  .foot .mono {
    color: var(--term-text-3, #a3a3a3);
  }

  .foot a {
    color: var(--term-text-3, #a3a3a3);
    border-bottom: 1px dotted #2a2a2a;
    text-decoration: none;
    transition: color 0.15s;
  }

  .foot a:hover {
    color: #00cc66;
  }

  /* ========== MOTION ========== */

  @media (prefers-reduced-motion: reduce) {
    .fpipe-line,
    .fpipe-line-v,
    .cursor,
    .dot.ok {
      animation: none;
    }
  }

  /* ========== RESPONSIVE ========== */

  @media (max-width: 1024px) {
    .metric-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .benefit-hero {
      grid-template-columns: 1fr;
    }

    .benefit-hero-split {
      grid-template-rows: none;
      grid-template-columns: repeat(3, 1fr);
    }

    .fmap {
      grid-template-columns: 1fr;
      grid-template-areas:
        'apps'
        'p1'
        'cols'
        'pv'
        'stak'
        'p2'
        'base'
        'p3'
        'reserve'
        'chan';
    }

    .fpipe {
      flex-direction: row;
      justify-content: flex-start;
      gap: 10px;
      padding: 8px 14px;
    }

    .fpipe .fpipe-line {
      width: 2px;
      height: 26px;
      background: repeating-linear-gradient(180deg, currentColor 0 7px, transparent 7px 14px);
      animation: dashflow-v 0.9s linear infinite;
    }

    .fpipe .fpipe-arrow {
      align-self: center;
      margin-top: 0;
    }

    .fpipe-v {
      flex-direction: row;
      justify-content: flex-start;
      gap: 10px;
      padding: 8px 14px;
    }

    .fpipe-line-v {
      min-height: 26px;
      flex: 0 0 auto;
    }

    .fchannel {
      grid-template-columns: 1fr;
    }

    .split {
      grid-template-columns: 1fr;
    }

    .side-layout {
      grid-template-columns: 1fr;
    }
  }

  @media (max-width: 640px) {
    .terminal {
      width: calc(100% - 16px);
      padding: 16px 0 40px;
    }

    .head-top {
      flex-direction: column;
      align-items: flex-start;
      gap: 6px;
    }

    .title {
      font-size: 22px;
    }

    .metric-grid {
      grid-template-columns: 1fr;
    }

    .benefit-hero-split {
      grid-template-columns: 1fr;
      grid-template-rows: repeat(3, 1fr);
    }

    .block {
      padding: 14px 14px 18px;
    }

    .block-head {
      flex-wrap: wrap;
    }

    .block-meta { flex-shrink: 1; overflow-wrap: anywhere; }
    .reserve-price-basis { grid-template-columns: minmax(0, 1fr); gap: 4px; }
    .reserve-price-basis strong + span { margin-top: 8px; }
    .refresh, .zoom-reset { min-height: 40px; }

    .chart-controls {
      width: 100%;
    }

    .chart-frame {
      --app-plot-height: 230px;
    }

    #chart-accrued-value .chart-frame {
      --app-plot-height: 310px;
    }

    .side-layout .chart-frame {
      --app-plot-height: 250px;
    }

    .spot-preview-row {
      grid-template-columns: auto minmax(0, 1fr);
      gap: 6px 10px;
    }

    .spot-rune,
    .spot-usd {
      text-align: left;
      min-width: 0;
    }
  }
</style>
