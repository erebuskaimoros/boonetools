<script>
  import { formatLocalDateTime } from './utils/datetime.js';
  import { onDestroy, onMount } from 'svelte';
  import { createVisiblePoll } from './utils/visible-poll.js';
  import TerminalAlert from './components/terminal/TerminalAlert.svelte';
  import CurrencySwitch from './components/terminal/CurrencySwitch.svelte';
  import RangeSummary from './charts/RangeSummary.svelte';
  import TimeSeriesChart from './charts/TimeSeriesChart.svelte';
  import { buildSystemIncomePolDepositOption } from './system-income-pol/charts.js';
  import DailyFeeChart from './system-income-pol/DailyFeeChart.svelte';
  import AssetAllocation from './system-income-pol/AssetAllocation.svelte';
  import SnapshotRaceCard from './system-income-pol/SnapshotRaceCard.svelte';
  import { subscribeLiveStream } from './api/chain-stream.js';
  import { getAssetLogo } from './constants/assets.js';
  import { fetchSystemIncomePol, fetchSystemIncomePolRaceFallback } from './system-income-pol/api.js';
  import {
    acceptSystemIncomePolSnapshot,
    bufferSystemIncomePolHead,
    buildSystemIncomePolDeploymentPulse,
    replaySystemIncomePolHeads,
    shouldResyncSystemIncomePolForHead
  } from './system-income-pol/live.js';
  import {
    SYSTEM_INCOME_POL_RANGES,
    buildFeeSnapshotRaceFromCore,
    buildSystemIncomePolAssetInventory,
    buildSystemIncomePolChart,
    formatE8Asset,
    formatE8Rune,
    formatE8Usd,
    formatPercent,
    normalizeSystemIncomePolPayload,
    selectSystemIncomePolRange,
    shortPoolLabel
  } from './system-income-pol/model.js';

  const REFRESH_MS = 2 * 60 * 1000;
  const DEPLOYMENT_PULSE_MS = 3_000;
  const GAP_RESYNC_COOLDOWN_MS = 5_000;
  const REDUNDANT_FEE_WARNING = 'Estimated fees exclude hours without an ownership seed';
  let payload = null;
  let snapshotPayload = null;
  let fallbackFeeSnapshotRace = null;
  let loading = true;
  let refreshing = false;
  let loadError = '';
  let rangeId = '30d';
  let chartUnit = 'rune';
  let feesExpanded = false;
  let depositChart;
  let zoomWindow = null;
  let refreshTimer;
  let resyncTimer;
  let chainSubscription;
  let deploymentPulseTimer;
  let recentHeads = [];
  let deploymentPulse = null;
  let streamStatus = 'connecting';
  let loadInFlight = false;
  let loadQueued = false;
  let loadGeneration = 0;
  let lastGapResyncAttemptAt = 0;

  $: deploymentPulseDetails = deploymentPulse
    ? `${formatE8Rune(deploymentPulse.runeE8)} RUNE to ${deploymentPulse.asset}` : '';
  $: dashboard = normalizeSystemIncomePolPayload(payload || {});
  $: feeSnapshotRace = dashboard.feeSnapshotRace || fallbackFeeSnapshotRace;
  $: chart = buildSystemIncomePolChart(dashboard.daily, { unit: chartUnit });
  $: rangeRows = selectSystemIncomePolRange(chart.points, rangeId);
  $: rows = zoomWindow
    ? rangeRows.filter((row) => row.day >= zoomWindow.startDay && row.day <= zoomWindow.endDay)
    : rangeRows;
  $: isChartZoomed = Boolean(zoomWindow);
  $: usdChartAvailable = dashboard.daily.some(row => Number.isFinite(row.deployedUsd));
  $: if (chartUnit === 'usd' && !usdChartAvailable) chartUnit = 'rune';
  $: chartUnitLabel = chartUnit === 'usd' ? 'USD' : 'RUNE';
  $: coverage = dashboard.coverage;
  $: feeApr24h = dashboard.summary.feeAprWindows['24h'];
  $: feeApr7d = dashboard.summary.feeAprWindows['7d'];
  $: feeApr30d = dashboard.summary.feeAprWindows['30d'];
  $: assetInventory = buildSystemIncomePolAssetInventory(dashboard.summary, dashboard.pools);
  $: visibleWarnings = dashboard.warnings.filter((warning) => warning !== REDUNDANT_FEE_WARNING);
  $: latestDay = dashboard.daily.at(-1) || null;

  function scheduleSilentResync(maxJitterMs = 500) {
    clearTimeout(resyncTimer);
    const upper = Math.max(150, Math.min(maxJitterMs, 1_500));
    const delayMs = 150 + Math.floor(Math.random() * Math.max(1, upper - 150));
    resyncTimer = setTimeout(() => {
      resyncTimer = null;
      if (document.visibilityState !== 'hidden') {
        load(true, { silent: true });
      }
    }, delayMs);
  }

  async function load(forceRefresh = false, options = {}) {
    if (loadInFlight) {
      if (forceRefresh) loadQueued = true;
      return;
    }
    loadInFlight = true;
    const generation = ++loadGeneration;
    const silent = Boolean(options.silent);
    if (!payload) loading = true;
    else if (!silent) refreshing = true;
    if (!silent) loadError = '';
    try {
      const nextSnapshot = await fetchSystemIncomePol({ forceRefresh });
      if (generation !== loadGeneration) return;
      snapshotPayload = acceptSystemIncomePolSnapshot(snapshotPayload, nextSnapshot);
      const baselineHeight = Math.max(0, Math.trunc(Number(snapshotPayload?.live?.through_height) || 0));
      recentHeads = recentHeads.filter((candidate) => Number(candidate.height) > baselineHeight);
      payload = replaySystemIncomePolHeads(snapshotPayload, recentHeads, payload);
      if (snapshotPayload?.fee_snapshot_race) {
        fallbackFeeSnapshotRace = null;
      } else {
        fetchSystemIncomePolRaceFallback({ forceRefresh })
          .then((core) => {
            if (generation !== loadGeneration || snapshotPayload?.fee_snapshot_race) return;
            const computed = buildFeeSnapshotRaceFromCore(core);
            if (computed) fallbackFeeSnapshotRace = computed;
          })
          .catch(() => {});
      }
      loadError = '';
    } catch (error) {
      if (generation !== loadGeneration) return;
      if (!silent || !payload) {
        loadError = error?.message || 'System Income POL data could not be loaded.';
      }
    } finally {
      loadInFlight = false;
      loading = false;
      refreshing = false;
      if (loadQueued) {
        loadQueued = false;
        load(true, { silent: true });
      }
    }
  }

  function handleChainHead(head) {
    const needsResync = shouldResyncSystemIncomePolForHead(snapshotPayload, recentHeads, head);
    const isNewHead = head.height > (snapshotPayload?.live?.through_height || 0)
      && !recentHeads.some((candidate) => candidate.height === head.height);
    const buffered = bufferSystemIncomePolHead(snapshotPayload, recentHeads, head);
    snapshotPayload = buffered.snapshot;
    recentHeads = buffered.recentHeads;
    const nextPulse = buildSystemIncomePolDeploymentPulse(head);
    if (isNewHead && nextPulse) {
      deploymentPulse = nextPulse;
      window.clearTimeout(deploymentPulseTimer);
      deploymentPulseTimer = window.setTimeout(() => {
        if (deploymentPulse?.height === head.height) deploymentPulse = null;
      }, DEPLOYMENT_PULSE_MS);
    }
    if (snapshotPayload) payload = replaySystemIncomePolHeads(snapshotPayload, recentHeads, payload);
    if (needsResync) {
      const now = Date.now();
      if (now - lastGapResyncAttemptAt >= GAP_RESYNC_COOLDOWN_MS) {
        lastGapResyncAttemptAt = now;
        load(true, { silent: true });
      }
    }
  }

  function handleStreamReset(reset) {
    scheduleSilentResync(Number(reset?.resync_jitter_ms) || 500);
  }

  onMount(() => {
    chainSubscription = subscribeLiveStream({
      onStateChange: (state) => {
        streamStatus = state?.status || 'closed';
      },
      onHead: handleChainHead,
      onReset: handleStreamReset
    });
    load(true);
    refreshTimer = createVisiblePoll(() => load(true, { silent: true }), {
      intervalMs: REFRESH_MS,
      immediate: false
    });
  });

  onDestroy(() => {
    refreshTimer?.stop();
    clearTimeout(resyncTimer);
    window.clearTimeout(deploymentPulseTimer);
    chainSubscription?.close();
  });

  function displayTimestamp(value, fallback = '—') {
    const parsed = Date.parse(value || '');
    if (!Number.isFinite(parsed)) return fallback;
    return formatLocalDateTime(parsed, { year: undefined });
  }

  function displayDay(value) {
    if (!value) return '—';
    const parsed = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(parsed.getTime())
      ? parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
      : value;
  }

  function assetTicker(asset) {
    const symbol = String(asset || '').split('.')[1] || String(asset || '');
    return symbol.split('-')[0] || 'ASSET';
  }

  function thorchainAddressUrl(address) {
    return `https://thorchain.net/address/${encodeURIComponent(address)}`;
  }

  function thorchainPoolUrl(asset) {
    return `https://thorchain.net/pool/${encodeURIComponent(asset)}`;
  }

  function feeEstimateLabel(summary) {
    if (summary.feeEstimateComplete) return 'HOURLY · COMPLETE';
    if (summary.feeHoursTotal <= 0) return 'HOURLY SEED · WARMING';
    const state = [];
    if (summary.feeHoursSeeded > 0) state.push('SEEDED');
    if (summary.feeHoursProvisional > 0) state.push('LIVE');
    const prefix = state.length ? `HOURLY · ${state.join(' + ')}` : 'HOURLY ESTIMATE';
    return `${prefix} · ${summary.feeHoursCovered}/${summary.feeHoursTotal} HOURS`;
  }

  function feeAprCoverageLabel(window) {
    if (!window || window.aprPercent === null) return 'WARMING · NO COMPLETE CAPITAL HOURS';
    const parts = [window.status.toUpperCase(), `${window.coveredHours}/${window.targetHours}H`];
    if (window.seededHours > 0) parts.push(`${window.seededHours} SEEDED`);
    return parts.join(' · ');
  }

  function setChartUnit(nextUnit) {
    if (nextUnit === 'usd' && !usdChartAvailable) return;
    chartUnit = nextUnit === 'usd' ? 'usd' : 'rune';
  }

  function setChartRange(nextRange) {
    rangeId = nextRange;
    resetChartZoom();
  }

  function resetChartZoom() {
    zoomWindow = null;
    depositChart?.resetZoom();
  }

  function coverageValue(source, ...keys) {
    for (const key of keys) {
      const value = source?.[key];
      if (value !== null && value !== undefined && value !== '') return value;
    }
    return '—';
  }
</script>

<svelte:head>
  <title>System Income POL | BooneTools</title>
  <meta
    name="description"
    content="Track live THORChain system income POL funding, deployments, pool ownership, assets held, and estimated fees."
  />
</svelte:head>

<main class="sipol-shell">
  <header class="terminal-header">
    <div>
      <span class="eyebrow">THORCHAIN · SYSTEM ECONOMICS</span>
      <h1>SYSTEM INCOME POL<span>_</span></h1>
      <p>System income routed into protocol-owned pool positions, observed from block events and reconciled against current pool state.</p>
    </div>
    <div class="header-actions">
      <div class="header-status">
        <span
          class="status-pill"
          class:live={streamStatus === 'live'}
          class:warn={streamStatus === 'reconnecting' || streamStatus === 'connecting'}
        >
          <span class="status-dot"></span>
          {#if streamStatus === 'live' && dashboard.liveHeight > 0}
            LIVE · BLOCK #{dashboard.liveHeight.toLocaleString('en-US')}
          {:else if streamStatus === 'live'}
            LIVE
          {:else if streamStatus === 'reconnecting'}
            RECONNECTING
          {:else if streamStatus === 'connecting'}
            CONNECTING
          {:else}
            POLLING 2M
          {/if}
        </span>
        <small class="snapshot-meta" class:stale={dashboard.stale}>
          {#if dashboard.stale}STALE · {/if}SNAPSHOT {displayTimestamp(dashboard.freshness.positions_as_of || dashboard.asOf)}
        </small>
      </div>
      <button class="refresh" on:click={() => load(true)} disabled={refreshing}>
        <span>[{refreshing ? '…' : 'R'}]</span> {refreshing ? 'RECONCILING' : 'REFRESH'}
      </button>
    </div>
  </header>

  {#if loadError}
    <TerminalAlert tone="err" tag="ERR">
      {loadError} <button class="inline-action" on:click={() => load(true)}>retry</button>
    </TerminalAlert>
  {:else if loading}
    <TerminalAlert tone="info" tag="SYNC">Loading the System Income POL read model…</TerminalAlert>
  {/if}
  {#if dashboard.stale}
    <TerminalAlert tone="warn" tag="STALE">Serving the last successful position reconciliation.</TerminalAlert>
  {/if}
  {#each visibleWarnings as warning}
    <TerminalAlert tone="warn" tag="DATA">{warning}</TerminalAlert>
  {/each}

  <section class="metric-grid" aria-label="System Income POL summary">
    <article class="metric metric--accent">
      <span class="metric-index">01</span>
      <span class="metric-label">POL TVL</span>
      <strong class="metric-value--green">{formatE8Usd(dashboard.summary.totalTvlUsdE8, true)}</strong>
      <small
        title={dashboard.summary.undeployedRune > 0
          ? `Deployed LP positions (${formatE8Usd(dashboard.summary.totalPositionValueUsdE8, true)}) + undeployed RUNE waiting in module (${formatE8Usd(dashboard.summary.undeployedRuneUsdE8, true)})`
          : 'Current POL LP position value plus undeployed RUNE waiting in the POL module.'}
      >{dashboard.summary.undeployedRune > 0 ? 'LP POSITIONS + MODULE RUNE' : 'CURRENT LP POSITION VALUE'}</small>
    </article>
    <article class="metric">
      <span class="metric-index">02</span>
      <span class="metric-label">POL / POOL DEPTH</span>
      <strong class="metric-value--green">{formatPercent(dashboard.summary.poolDepthSharePercent, 1)}</strong>
      <small title="Current POL LP position value divided by total two-sided THORChain pool depth, including staged pools.">OF TOTAL TC POOL DEPTH</small>
    </article>
    <article class="metric">
      <span class="metric-index">03</span>
      <span class="metric-label">RUNE DEPOSITED</span>
      {#if dashboard.moduleAddress}
        <a
          class="metric-link"
          href={thorchainAddressUrl(dashboard.moduleAddress)}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`View POL module address ${dashboard.moduleAddress} on thorchain.net (opens in a new tab)`}
        >
          <img class="metric-rune-icon" src="/assets/coins/RUNE-ICON.svg" alt="" aria-hidden="true" />
          <strong>{formatE8Rune(dashboard.summary.totalDeployedE8, true)}</strong>
          <span class="external-mark" aria-hidden="true">↗</span>
        </a>
      {:else}
        <strong>{formatE8Rune(dashboard.summary.totalDeployedE8, true)}</strong>
      {/if}
      {#if deploymentPulse}
        {#key deploymentPulse.height}
          <span
            class="deployment-pulse"
            role="status"
            aria-live="polite"
            title={deploymentPulseDetails}
            aria-label={`New POL deployment: ${deploymentPulseDetails}`}
          >+{formatE8Rune(deploymentPulse.runeE8)} RUNE → {deploymentPulse.label}</span>
        {/key}
      {:else}
        <small>TOTAL · EXACT BLOCK FLOW</small>
      {/if}
    </article>
    <button
      type="button"
      class="metric metric--fees metric-toggle"
      aria-expanded={feesExpanded}
      aria-controls="pol-fees-history"
      aria-label="Estimated fees earned daily chart"
      on:click={() => feesExpanded = !feesExpanded}
    >
      <span class="metric-index">04</span>
      <span class="metric-label">EST. FEES EARNED</span>
      <span class="metric-pair fee-metric-pair">
        <span>
          <strong>{formatE8Usd(dashboard.summary.totalEstimatedFeesUsdE8, true)}</strong>
          <small>TOTAL EST.</small>
        </span>
        <span class="metric-separator" aria-hidden="true">/</span>
        <span>
          <strong>{formatPercent(feeApr24h?.aprPercent, 1)}</strong>
          <small>24H EST. APR</small>
        </span>
      </span>
      <small class="metric-foot">{feeAprCoverageLabel(feeApr24h)}</small>
    </button>
    <article class="metric">
      <span class="metric-index">05</span>
      <span class="metric-label">SYSTEM INCOME → POL</span>
      <strong>{formatPercent(dashboard.summary.polReserveSystemIncomePercent, 1)}</strong>
      <small>POLRESERVESYSTEMINCOMEBPS</small>
    </article>
    <article class="metric metric--position">
      <span class="metric-index">06</span>
      <span class="metric-label">RUNE “BURNED”</span>
      <div class="metric-pair">
        <span>
          <strong class="metric-value--orange">{formatE8Rune(dashboard.summary.totalRuneHeldE8, true)}</strong>
          <small
            title={dashboard.summary.undeployedRune > 0
              ? `LP RUNE held (${formatE8Rune(dashboard.summary.lpRuneHeldE8, true)}) + undeployed module RUNE (${formatE8Rune(dashboard.summary.undeployedRuneE8, true)})`
              : undefined}
          >RUNE HELD</small>
        </span>
        <span class="metric-separator" aria-hidden="true">/</span>
        <span>
          <strong class="metric-value--orange">{formatPercent(dashboard.summary.runeHeldSystemIncomeSharePercent, 1)}</strong>
          <small
            class:income-pending={dashboard.summary.systemIncomeSharePending}
            title={dashboard.summary.systemIncomeSharePending
              ? 'Last confirmed percentage. Waiting for complete system-income block data.'
              : undefined}
          >{dashboard.summary.systemIncomeSharePending ? 'OF INCOME · SYNCING' : 'OF SYSTEM INCOME'}</small>
        </span>
      </div>
    </article>
  </section>

  <div id="pol-fees-history" hidden={!feesExpanded}>
    {#if feesExpanded}<DailyFeeChart daily={dashboard.daily} />{/if}
  </div>

  <section class="panel asset-panel" aria-labelledby="assets-title">
    <div class="panel-heading">
      <div>
        <h2 id="assets-title">CURRENT ASSETS HELD BY POL</h2>
        <p>Redeemable LP inventory plus undeployed RUNE waiting in the POL module, by USD value at the latest position reconciliation.</p>
      </div>
      <span class="panel-meta">{assetInventory.length} ASSETS · {displayTimestamp(dashboard.freshness.positions_as_of)}</span>
    </div>
    <AssetAllocation inventory={assetInventory} {loading} />
  </section>

  <section class="panel history-panel" aria-label="Daily and cumulative POL deposits">
    {#if rangeRows.length}
      <RangeSummary
        rows={rangeRows}
        window={zoomWindow}
        extraCards={1}
        metrics={[{ field: 'depositedPlotValue', label: 'Deposits', kind: 'flow', unit: chartUnit === 'usd' ? 'usd' : 'RUNE', statistics: ['total', 'average'] }]}
      >
        <svelte:fragment slot="extra-card">
          <SnapshotRaceCard
            race={feeSnapshotRace}
            liveHeight={dashboard.liveHeight}
            {loading}
          />
        </svelte:fragment>
      </RangeSummary>
      <div class="chart-wrap">
        <TimeSeriesChart bind:this={depositChart} points={rangeRows} historyPoints={chart.points}
          options={{ unit: chartUnit }} buildOption={buildSystemIncomePolDepositOption}
          {zoomWindow} onZoom={(window) => zoomWindow = window}
          hasData={rangeRows.length > 0} loading={refreshing}
          deferOnHover={false}
          ariaLabel={`POL deposits stacked by recipient pool in ${chartUnitLabel}, with cumulative total. Hover or tap for amounts; drag to zoom; double-click to reset.`}
          height="280px" narrowHeight="240px">
          <div slot="controls" class="chart-controls" role="group" aria-label="Deposit plot controls">
            <div class="unit-group" role="group" aria-label="Chart denomination">
              <CurrencySwitch unit={chartUnit} usdAvailable={usdChartAvailable}
                ariaLabel="POL deposits in US dollars"
                title={usdChartAvailable ? 'Use each UTC day’s closing RUNE/USD price' : 'Historical daily RUNE/USD prices unavailable'}
                onChange={setChartUnit} />
            </div>
            <div class="range-group" role="group" aria-label="History range">
              {#each SYSTEM_INCOME_POL_RANGES as range}
                <button class:active={rangeId === range.id} aria-pressed={rangeId === range.id} on:click={() => setChartRange(range.id)}>[{range.label}]</button>
              {/each}
              <button aria-label="Zoom in on POL deposits" on:click={() => depositChart?.zoomBy(0.5)}>[+]</button>
              <button aria-label="Zoom out on POL deposits" disabled={!isChartZoomed} on:click={() => depositChart?.zoomBy(2)}>[−]</button>
              <button class="zoom-reset" disabled={!isChartZoomed} on:click={resetChartZoom}>[RESET]</button>
            </div>
          </div>
        </TimeSeriesChart>
      </div>
      <div class="legend">

        <small>{displayDay(rows[0]?.day)} → {displayDay(rows.at(-1)?.day)} · {chartUnitLabel}{chartUnit === 'usd' ? ' · HISTORICAL DAILY PRICE' : ''}</small>
      </div>
      {#if chartUnit === 'usd' && rows.some(point => point.cumulativeDepositedValue === null)}
        <p class="chart-price-note">Missing daily prices are shown as unavailable. The cumulative USD line stops where historical pricing is incomplete.</p>
      {/if}
    {:else}
      <div class="empty-chart">NO DAILY HISTORY AVAILABLE</div>
    {/if}
  </section>

  <section class="panel" aria-labelledby="positions-title">
    <div class="panel-heading">
      <div>
        <span class="section-index">[01]</span>
        <h2 id="positions-title">CURRENT POOL POSITIONS</h2>
        <p>LP ownership and redeemable pool legs. Deployments update per block; values reconcile with the current pool snapshot.</p>
      </div>
      <span class="panel-meta">{dashboard.pools.length} POOLS · {displayTimestamp(dashboard.freshness.positions_as_of)}</span>
    </div>
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th>POOL</th>
            <th>POSITION VALUE</th>
            <th title="Pool depth added by POL, relative to the remaining non-POL depth.">% DEEPER</th>
            <th>RUNE HELD</th>
            <th>ASSET HELD</th>
            <th>GROSS DEPLOYED</th>
            <th>EST. FEES</th>
          </tr>
        </thead>
        <tbody>
          {#each dashboard.pools as pool}
            <tr>
              <td>
                <a
                  class="pool-link"
                  href={thorchainPoolUrl(pool.asset)}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={pool.asset}
                  aria-label={`View ${pool.asset} pool on thorchain.net (opens in a new tab)`}
                >
                  <img class="table-token-icon" src={getAssetLogo(pool.asset) || '/assets/coins/fallback-logo.svg'} alt="" aria-hidden="true" />
                  <strong>{shortPoolLabel(pool.asset)}</strong>
                  <span class="external-mark" aria-hidden="true">↗</span>
                </a>
                <small>{pool.status || 'UNKNOWN'}</small>
              </td>
              <td class="accent">{formatE8Usd(pool.positionValueUsdE8)} <small>USD · CURRENT</small></td>
              <td title="POL liquidity ÷ non-POL liquidity × 100, using current proportional holdings.">{formatPercent(pool.depthIncreasePercent, 1)} <small>VS. WITHOUT POL</small></td>
              <td>{formatE8Rune(pool.runeHeldE8)} <small class="token-name"><img src={getAssetLogo('THOR.RUNE')} alt="" aria-hidden="true" />RUNE</small></td>
              <td>{formatE8Asset(pool.assetHeldE8)} <small class="token-name"><img src={getAssetLogo(pool.asset) || '/assets/coins/fallback-logo.svg'} alt="" aria-hidden="true" />{assetTicker(pool.asset)}</small></td>
              <td>{formatE8Rune(pool.runeDepositedE8)} <small class="token-name"><img src={getAssetLogo('THOR.RUNE')} alt="" aria-hidden="true" />RUNE</small></td>
              <td class="fee">{formatE8Usd(pool.estimatedFeesUsdE8)} <small>USD · EST.</small></td>
            </tr>
          {:else}
            <tr><td class="empty" colspan="7">NO SYSTEM INCOME POL POSITIONS OBSERVED</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>

  <section class="coverage-grid" aria-label="DATA COVERAGE">
    <article class="panel coverage-panel">
      <div class="panel-heading compact">
        <div><span class="section-index">[02]</span><h2>DATA COVERAGE</h2></div>
      </div>
      <dl>
        <div><dt>EVENT HEIGHT RANGE</dt><dd>{coverageValue(coverage, 'first_height', 'start_height')} → {coverageValue(coverage, 'last_height', 'end_height')}</dd></div>
        <div><dt>OBSERVED BLOCKS</dt><dd>{coverageValue(coverage, 'observed_blocks', 'blocks_observed')}</dd></div>
        <div><dt>MISSING / REPAIRED</dt><dd>{coverageValue(coverage, 'missing_blocks')} / {coverageValue(coverage, 'repaired_blocks')}</dd></div>
        <div><dt>POSITION POOLS</dt><dd>{coverageValue(coverage, 'position_pools', 'pools_observed', 'active_pool_count')}</dd></div>
        <div><dt>HISTORY THROUGH</dt><dd>{displayDay(coverageValue(coverage, 'through_day', 'history_through_day') === '—' ? latestDay?.day : coverageValue(coverage, 'through_day', 'history_through_day'))}</dd></div>
        <div><dt>24H EST. FEE APR</dt><dd>{formatPercent(feeApr24h?.aprPercent, 1)} · {feeAprCoverageLabel(feeApr24h)}</dd></div>
        <div><dt>7D EST. FEE APR</dt><dd>{formatPercent(feeApr7d?.aprPercent, 1)} · {feeAprCoverageLabel(feeApr7d)}</dd></div>
        <div><dt>30D EST. FEE APR</dt><dd>{formatPercent(feeApr30d?.aprPercent, 1)} · {feeAprCoverageLabel(feeApr30d)}</dd></div>
      </dl>
    </article>
    <article class="panel method-panel">
      <div class="panel-heading compact">
        <div><span class="section-index">[03]</span><h2>ACCOUNTING NOTES</h2></div>
      </div>
      <p><b>Exact flows:</b> system income funding and deployments are read from finalized block events and replayed after stream gaps.</p>
      <p><b>Current holdings:</b> LP units, pool ownership, LP RUNE held, and external assets reconcile against THORNode pool state. POL TVL, THOR.RUNE held, and RUNE “burned” also include undeployed RUNE waiting in the <code>pol_reserve</code> module.</p>
      <p><b>Pool-depth share:</b> current deployed POL LP position value divided by total two-sided THORChain pool depth, including staged pools. Both use pool exchange rates from the position reconciliation; undeployed module RUNE is excluded.</p>
      <p><b>Fee estimate:</b> pool liquidity fees are multiplied by SIPOL’s time-weighted pool share. This is not position P&amp;L.</p>
      <p><b>Estimated APR:</b> completed hourly fee estimates are divided by matching average SIPOL position-value hours and annualized without compounding. Seeded hours are labeled until measured values replace them.</p>
      <p><b>Snapshot race:</b> ranks currently eligible Available L1 pools by cycle liquidity fees divided by pool RUNE depth, matching THORNode’s snapshot selection rules (gas assets and TOR anchors, excluding halted, deposit-paused, or blacklisted pools).</p>
      <span class="source-line">SOURCE · THORNODE BLOCK EVENTS + CORE POOL SNAPSHOT + POOL ANALYSIS READ MODEL</span>
    </article>
  </section>
</main>

<style>
  .sipol-shell {
    container: sipol / inline-size;
    min-height: 100%;
    padding: 26px 24px 70px;
    color: var(--term-text-body);
    background: var(--term-bg);
    font-family: 'JetBrains Mono', monospace;
  }
  .terminal-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 24px;
    max-width: 1440px;
    margin: 0 auto 18px;
  }
  .eyebrow, .section-index, .source-line {
    font-family: 'JetBrains Mono', monospace;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: .14em;
    text-transform: uppercase;
  }
  .metric-label, th, dt {
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: .12em;
    text-transform: uppercase;
  }
  .eyebrow, .section-index { color: var(--term-accent); }
  h1 {
    margin: 7px 0 8px;
    color: var(--term-text);
    font: 800 30px/1.1 'JetBrains Mono', monospace;
    letter-spacing: .05em;
  }
  h1 span { color: var(--term-accent); animation: blink 1s steps(1) infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  .terminal-header p, .panel-heading p {
    max-width: 880px;
    margin: 0;
    color: var(--term-text-2);
    font: 14px/1.55 'DM Sans', sans-serif;
  }
  .header-actions {
    display: flex;
    align-items: flex-end;
    gap: 12px;
    flex-shrink: 0;
  }
  .header-status {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 4px;
  }
  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border: 1px solid var(--term-border);
    border-radius: 9999px;
    color: var(--term-text-3);
    font: 700 10px/1.2 'JetBrains Mono', monospace;
    letter-spacing: .1em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .status-pill.live {
    border-color: var(--term-accent-edge);
    color: var(--term-accent);
  }
  .status-pill.warn {
    color: var(--term-amber);
  }
  .status-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--term-text-4);
  }
  .status-pill.live .status-dot {
    background: var(--term-accent);
    box-shadow: 0 0 6px rgba(0, 204, 102, 0.4);
    animation: pulse-dot 2s infinite;
  }
  .status-pill.warn .status-dot {
    background: var(--term-amber);
  }
  @keyframes pulse-dot { 50% { opacity: .45; } }
  .snapshot-meta {
    color: var(--term-text-3);
    font: 600 10px/1.2 'JetBrains Mono', monospace;
    letter-spacing: .06em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .snapshot-meta.stale {
    color: var(--term-amber);
  }
  .refresh, .range-group button, .inline-action {
    border: 1px solid var(--term-border);
    border-radius: 0;
    color: var(--term-text-2);
    background: transparent;
    font: 600 12px/1 'JetBrains Mono', monospace;
    cursor: pointer;
  }
  .refresh { padding: 9px 12px; }
  .refresh span { color: var(--term-accent); }
  .refresh:hover, .range-group button:hover, .range-group button.active { border-color: var(--term-accent); color: var(--term-accent); }
  .refresh:disabled { opacity: .55; cursor: wait; }
  .inline-action { margin-left: 8px; padding: 3px 6px; color: var(--term-accent); }
  :global(.sipol-shell > .terminal-alert) { max-width: 1440px; margin-left: auto; margin-right: auto; }
  .metric-grid {
    display: grid;
    grid-template-columns: 1fr;
    gap: 1px;
    max-width: 1440px;
    margin: 0 auto 14px;
    border: 1px solid var(--term-border);
    background: var(--term-border);
  }
  .metric {
    position: relative;
    min-width: 0;
    min-height: 112px;
    padding: 17px 18px;
    background: var(--term-surface);
  }
  .metric:hover { background: var(--term-surface-hover); }
  .metric-index { position: absolute; top: 10px; right: 11px; color: var(--term-accent); font-size: 9px; }
  .metric-label { display: block; margin-bottom: 12px; padding-right: 6px; color: var(--term-text-3); }
  .metric strong { display: block; color: var(--term-text); font-size: 25px; line-height: 1.1; }
  .metric small { display: block; margin-top: 8px; color: var(--term-text-3); font-size: 12px; letter-spacing: .04em; overflow-wrap: anywhere; }
  .metric small.income-pending { color: var(--term-amber); }
  .metric .metric-value--green { color: var(--term-accent); }
  .metric .metric-value--orange { color: var(--term-amber); }
  .metric--fees strong { color: var(--term-amber); }
  .metric-toggle { width: 100%; border: 0; border-radius: 0; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .metric-toggle:focus-visible { outline: 2px solid var(--term-accent); outline-offset: -2px; }
  .metric-pair { display: grid; grid-template-columns: auto auto auto; align-items: flex-start; justify-content: start; gap: 10px; }
  .metric-pair > span { min-width: 0; }
  .metric-pair strong { font-size: clamp(21px, 1.6vw, 25px); white-space: nowrap; }
  .fee-metric-pair { gap: 8px; }
  .metric-pair.fee-metric-pair strong { font-size: clamp(18px, 1.35vw, 23px); }
  .fee-metric-pair small { margin-top: 6px; }
  .metric .metric-foot { margin-top: 7px; font-size: 10px; white-space: nowrap; }
  .metric-pair small { white-space: nowrap; }
  .metric-pair .metric-separator { color: var(--term-amber); font-size: clamp(21px, 1.6vw, 25px); font-weight: 700; line-height: 1.1; }
  .metric-link, .pool-link { color: inherit; text-decoration: none; }
  .metric-link { display: inline-flex; align-items: center; gap: 6px; }
  .metric-rune-icon { width: 20px; height: 20px; flex: 0 0 20px; object-fit: contain; }
  .pool-link { display: inline-flex; align-items: baseline; gap: 5px; }
  .table-token-icon { width: 14px; height: 14px; flex: 0 0 14px; align-self: center; object-fit: contain; }
  .metric-link:hover strong, .pool-link:hover strong { color: var(--term-accent); }
  .metric-link:focus-visible, .pool-link:focus-visible { outline: 1px solid var(--term-accent); outline-offset: 3px; }
  .external-mark { color: var(--term-accent); font-size: 10px; line-height: 1; }
  .deployment-pulse {
    display: block;
    margin-top: 8px;
    color: var(--term-accent);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: .04em;
    overflow-wrap: anywhere;
    animation: deployment-flash 3s ease-out both;
  }
  @keyframes deployment-flash {
    0% { opacity: 0; }
    6%, 82% { opacity: 1; }
    100% { opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .status-pill.live .status-dot,
    .deployment-pulse { animation: none; opacity: 1; }
  }
  .panel {
    max-width: 1440px;
    margin: 0 auto 14px;
    border: 1px solid var(--term-border);
    background: var(--term-surface);
  }
  .panel-heading {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 20px;
    padding: 16px 18px;
    border-bottom: 1px solid var(--term-border);
  }
  .panel-heading > div:first-child { position: relative; padding-left: 36px; }
  .asset-panel .panel-heading > div:first-child { padding-left: 0; }
  .section-index { position: absolute; left: 0; top: 2px; }
  h2 { margin: 0 0 5px; color: var(--term-text); font: 700 13px/1.2 'JetBrains Mono', monospace; letter-spacing: .07em; }
  .panel-heading:not(.compact) h2 { color: var(--term-text-strong); font-size: 16px; font-weight: 800; letter-spacing: .075em; }
  .panel-meta { color: var(--term-text-3); font-size: 12px; white-space: nowrap; }
  .table-scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font: 13px/1.45 'JetBrains Mono', monospace; }
  th, td { padding: 11px 14px; border-bottom: 1px solid var(--term-border-faint); text-align: right; white-space: nowrap; }
  th { position: sticky; top: 0; color: var(--term-text-3); background: var(--term-surface); }
  .table-scroll th { font-size: 12px; }
  th:first-child, td:first-child { text-align: left; }
  td { color: var(--term-text-2); }
  td strong { color: var(--term-text); }
  td small { display: block; margin-top: 4px; color: var(--term-text-3); font-size: 12px; }
  td small.token-name { display: flex; align-items: center; justify-content: flex-end; gap: 5px; }
  .token-name img { width: 13px; height: 13px; object-fit: contain; }
  td.accent { color: var(--term-accent); }
  td.fee { color: var(--term-amber); }
  tbody tr:hover { background: var(--term-surface-hover); }
  .empty { padding: 28px; color: var(--term-text-3); text-align: center !important; font-size: 12px; }
  .chart-controls { display: flex; align-items: center; justify-content: flex-end; gap: 6px 12px; flex-wrap: wrap; padding: 0 0 8px; }
  .unit-group, .range-group { display: flex; gap: 5px; }
  .range-group { flex-wrap: wrap; }
  .unit-group { padding-right: 10px; border-right: 1px solid var(--term-border); }
  .range-group button { min-height: 34px; padding: 6px 8px; }
  .range-group .zoom-reset { color: var(--term-accent); border-color: var(--term-accent-edge); }
  .range-group button:disabled { color: var(--term-text-5); border-color: var(--term-border); opacity: .45; cursor: default; }
  .chart-wrap { padding: 8px 14px 0; }
  .history-panel :global(.range-summary) { margin-top: 0; }
  .history-panel :global(.range-summary > dl) { border-top: 0; border-left: 0; }
  .history-panel :global(.range-summary > p) { padding: 0 12px; }
  .legend { display: flex; align-items: center; gap: 18px; padding: 11px 18px; border-top: 1px solid var(--term-border-faint); color: var(--term-text-2); font-size: 12px; }
  .legend small { margin-left: auto; color: var(--term-text-3); }
  .chart-price-note { margin: 0; padding: 12px 18px; color: var(--term-text-2); font-size: 13px; }
  .empty-chart { padding: 60px 20px; color: var(--term-text-3); text-align: center; font-size: 12px; }
  .coverage-grid { display: grid; grid-template-columns: minmax(300px, .8fr) minmax(420px, 1.2fr); gap: 14px; max-width: 1440px; margin: 0 auto; }
  .coverage-grid .panel { width: 100%; margin: 0; }
  .panel-heading.compact { padding: 13px 16px; }
  .panel-heading.compact h2 { margin: 0; }
  dl { margin: 0; }
  dl > div { display: flex; justify-content: space-between; gap: 20px; padding: 10px 16px; border-bottom: 1px solid var(--term-border-faint); }
  dl > div:last-child { border-bottom: 0; }
  dt { color: var(--term-text-3); }
  dd { margin: 0; color: var(--term-text); font-size: 12px; text-align: right; }
  .method-panel > p { margin: 12px 16px; color: var(--term-text-2); font: 14px/1.55 'DM Sans', sans-serif; }
  .method-panel b { color: var(--term-text); font-family: 'JetBrains Mono', monospace; font-size: 12px; }
  .source-line { display: block; margin: 14px 16px; color: var(--term-text-3); font-size: 12px; line-height: 1.5; }
  @container sipol (min-width: 640px) {
    .metric-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @container sipol (min-width: 960px) {
    .metric-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
  @container sipol (min-width: 1320px) {
    .metric-grid { grid-template-columns: repeat(6, minmax(0, 1fr)); }
    .metric { padding: 17px 12px; }
    .metric-label { font-size: 11px; letter-spacing: .06em; }
    .metric strong { font-size: 22px; }
    .metric-pair, .fee-metric-pair { gap: 6px; }
    .metric-pair strong { font-size: 20px; }
    .metric small { font-size: 11px; letter-spacing: 0; }
  }
  @media (max-width: 900px) {
    .sipol-shell { padding: 18px 12px 56px; }
    .terminal-header, .panel-heading { align-items: flex-start; flex-direction: column; }
    th:first-child, td:first-child:not([colspan]) {
      position: sticky;
      left: 0;
      z-index: 1;
      background: var(--term-surface);
      box-shadow: 1px 0 var(--term-border);
    }
    .coverage-grid { grid-template-columns: 1fr; }
    .chart-wrap { padding: 8px 0 0; }
  }
  @media (max-width: 560px) {
    h1 { font-size: 24px; }
    .header-actions { width: 100%; flex-direction: column; align-items: stretch; }
    .header-status { align-items: flex-start; }
    .terminal-header .refresh { width: 100%; min-height: 40px; }
    .metric { min-height: 0; padding: 10px 12px; }
    .metric-label { margin-bottom: 6px; }
    .metric strong { font-size: 21px; }
    .metric small { margin-top: 4px; }
    .range-group button { min-height: 40px; }
    .chart-controls { padding: 0 8px 8px; }
    .range-group { width: 100%; justify-content: flex-end; }
    .unit-group { padding: 0; border: 0; }
    .legend { flex-wrap: wrap; }
    .legend small { width: 100%; margin-left: 0; }
  }
</style>
