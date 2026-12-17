<script>
  import { onDestroy, onMount } from 'svelte';
  import TimeSeriesChart from './charts/TimeSeriesChart.svelte';
  import { buildPolTrackerOption, buildProtocolOwnedTcyOption } from './pol-tracker/charts.js';
  import TerminalAlert from './components/terminal/TerminalAlert.svelte';
  import { fetchPolTracker } from './pol-tracker/api.js';
  import {
    POL_TRACKER_GROUPS,
    POL_TRACKER_RANGES,
    POL_TRACKER_SERIES,
    POL_TRACKER_TCY_FLOW_SERIES,
    POL_TRACKER_TCY_TOTAL_SUPPLY,
    buildProtocolOwnedTcyChartRows,
    formatPolTrackerPrice,
    formatPolTrackerRune,
    formatPolTrackerTcy,
    formatPolTrackerUsd,
    normalizePolTrackerPayload,
    relevantPolTrackerPools,
    selectPolTrackerRange,
    summarizeProtocolOwnedTcyFlow,
    totalPolTrackerValue
  } from './pol-tracker/model.js';

  const REFRESH_MS = 5 * 60 * 1000;
  const TCY_COLLAPSED_STORAGE_KEY = 'boonetools:pol-tvl:tcy-collapsed:v1';
  const TCY_FLOW_RANGES = Object.freeze([
    { id: '30d', label: '30D', days: 30 },
    { id: '90d', label: '90D', days: 90 },
    { id: 'all', label: 'ALL', days: null }
  ]);

  function readTcyCollapsedPreference() {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(TCY_COLLAPSED_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function writeTcyCollapsedPreference(collapsed) {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(TCY_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
    } catch {
      // Ignore storage quota or privacy-mode errors.
    }
  }

  let payload = null;
  let loading = true;
  let refreshing = false;
  let loadError = '';
  let rangeId = 'all';
  let chartHost;
  let hiddenSeries = [];
  let hoveredDay = null;
  let inspectedDay = '';
  let zoomWindow = null;
  let tcyCollapsed = readTcyCollapsedPreference();
  let tcyRangeId = 'all';
  let tcyChartHost;
  let tcyHiddenSeries = [];
  let tcyHoveredDay = null;
  let tcyZoomWindow = null;
  let refreshTimer;

  $: dashboard = normalizePolTrackerPayload(payload || {});
  $: rangeRows = selectPolTrackerRange(dashboard.daily, rangeId);
  $: rows = zoomWindow
    ? rangeRows.filter(row => row.day >= zoomWindow.startDay && row.day <= zoomWindow.endDay)
    : rangeRows;
  $: isZoomed = Boolean(zoomWindow);
  $: chartGroup = POL_TRACKER_GROUPS[0];
  $: selected = rows.find(row => row.day === hoveredDay)
    || rows.find(row => row.day === inspectedDay) || rows.at(-1) || null;
  $: displayedTotal = totalPolTrackerValue(selected);
  $: relevantPools = relevantPolTrackerPools(dashboard.latestPools);
  $: latest = dashboard.latest;
  $: currentSystemIncomePol = dashboard.currentSystemIncomePol;
  $: systemIncomePolUsd = currentSystemIncomePol?.positionUsd ?? latest?.systemIncomePolUsd;
  $: systemIncomePolRune = currentSystemIncomePol?.positionRune ?? latest?.systemIncomePolRune;
  $: currentProtocolOwnedTcy = dashboard.currentProtocolOwnedTcy;
  $: protocolOwnedTcyAmount = currentProtocolOwnedTcy?.tcy ?? latest?.protocolOwnedTcy;
  $: protocolOwnedTcyPriceUsd = currentProtocolOwnedTcy?.priceUsd ?? latest?.protocolOwnedTcyPriceUsd;
  $: protocolOwnedTcyUsd = currentProtocolOwnedTcy?.valueUsd ?? latest?.protocolOwnedTcyUsd;
  $: protocolOwnedTcySupplyShare = currentProtocolOwnedTcy?.supplySharePercent
    ?? (protocolOwnedTcyAmount !== null && protocolOwnedTcyAmount !== undefined
      ? (protocolOwnedTcyAmount / POL_TRACKER_TCY_TOTAL_SUPPLY) * 100
      : null);
  $: tcyClaimModuleTcy = currentProtocolOwnedTcy?.claimModuleTcy ?? latest?.tcyClaimModuleTcy;
  $: tcyUnclaimedClaimerTcy = currentProtocolOwnedTcy?.unclaimedClaimerTcy
    ?? (tcyClaimModuleTcy !== null && protocolOwnedTcyAmount !== null
      ? Math.max(0, tcyClaimModuleTcy - protocolOwnedTcyAmount)
      : null);
  $: tcyPendingRune = currentProtocolOwnedTcy?.pendingRune ?? latest?.tcyClaimModuleRune;
  $: tcyModuleShort = currentProtocolOwnedTcy?.moduleAddress
    ? `…${currentProtocolOwnedTcy.moduleAddress.slice(-4)}`
    : '…fcyd';
  $: tcyAllRows = buildProtocolOwnedTcyChartRows(dashboard.daily);
  $: tcyRangeRows = selectPolTrackerRange(tcyAllRows, tcyRangeId);
  $: tcyVisibleRows = tcyZoomWindow
    ? tcyRangeRows.filter(row => row.day >= tcyZoomWindow.startDay && row.day <= tcyZoomWindow.endDay)
    : tcyRangeRows;
  $: tcyIsZoomed = Boolean(tcyZoomWindow);
  $: tcySelectedRow = tcyVisibleRows.find(row => row.day === tcyHoveredDay) || tcyVisibleRows.at(-1) || null;
  $: tcyFlowSummary = summarizeProtocolOwnedTcyFlow(tcyVisibleRows);
  $: latestTotal = totalPolTrackerValue(latest);
  $: latestMetrics = dashboard.latestMetrics;

  onMount(() => {
    load({ forceRefresh: true });
    refreshTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') load({ forceRefresh: true, silent: true });
    }, REFRESH_MS);
  });

  onDestroy(() => clearInterval(refreshTimer));

  async function load(options = {}) {
    if (refreshing) return;
    refreshing = true;
    if (!options.silent) loading = !payload;
    loadError = '';
    try {
      payload = await fetchPolTracker({ forceRefresh: options.forceRefresh });
    } catch (error) {
      loadError = error?.message || 'POL TVL history is unavailable.';
    } finally {
      loading = false;
      refreshing = false;
    }
  }

  function setRange(nextRange) {
    rangeId = nextRange;
    zoomChanged(null);
  }
  function zoomChanged(window) {
    zoomWindow = window;
    hoveredDay = null;
    inspectedDay = '';
  }
  function resetZoom() { chartHost?.resetZoom(); }

  function toggleTcyCollapsed() {
    tcyCollapsed = !tcyCollapsed;
    writeTcyCollapsedPreference(tcyCollapsed);
  }
  function setTcyRange(nextRange) {
    tcyRangeId = nextRange;
    tcyZoomChanged(null);
  }
  function tcyZoomChanged(window) {
    tcyZoomWindow = window;
    tcyHoveredDay = null;
  }
  function resetTcyZoom() { tcyChartHost?.resetZoom(); }

  function axisDate(value) {
    if (!value) return '';
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
      .format(new Date(`${value}T00:00:00Z`));
  }

  function fullDate(value) {
    if (!value) return '—';
    return new Intl.DateTimeFormat('en-US', {
      year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'
    }).format(new Date(`${value}T00:00:00Z`));
  }

</script>

<svelte:head>
  <title>POL TVL | BooneTools</title>
  <meta name="description" content="Daily THORChain synth backing, Treasury LP, legacy Reserve POL, System Income POL, and protocol-owned TCY history." />
</svelte:head>

<main class="pol-shell">
  <header class="terminal-header">
    <div>
      <p class="eyebrow">$ boonetools pol-tvl --from 2025-02-01</p>
      <h1>POL TVL</h1>
      <p class="subtitle">Daily protocol liquidity and liability state at completed UTC day-end blocks.</p>
    </div>
    <div class="header-state">
      <span class:stale={dashboard.stale} class="state-dot"></span>
      <span>{loading ? 'SYNCING' : dashboard.stale ? 'STALE' : loadError ? 'ERROR' : 'READY'}</span>
      <button class="refresh" on:click={() => load({ forceRefresh: true })} disabled={refreshing}>
        [{refreshing ? '…' : 'R'}] REFRESH
      </button>
    </div>
  </header>

  {#if loadError}
    <TerminalAlert tone="err" tag="ERR">{loadError}</TerminalAlert>
  {:else if loading}
    <TerminalAlert tone="info" tag="SYNC">Loading the durable daily read model…</TerminalAlert>
  {/if}

  {#if dashboard.stale}
    <TerminalAlert tone="warn" tag="STALE">The latest successful daily model is older than its 36-hour freshness window.</TerminalAlert>
  {/if}

  {#if dashboard.warnings.length}
    <TerminalAlert tone="warn" tag="GAP">
      {dashboard.warnings[0]}{dashboard.warnings.length > 1 ? ` (+${dashboard.warnings.length - 1} more)` : ''}
    </TerminalAlert>
  {/if}

  {#if payload}
    <section class="metric-grid metric-grid--summary" aria-label="Latest POL TVL summary">
      <article class="metric metric--total">
        <span class="metric-label">TOTAL TRACKED VALUE</span>
        <strong>{formatPolTrackerUsd(latestTotal, true)}</strong>
        <small>pool liquidity + protocol-owned TCY · {fullDate(latest?.day)}</small>
      </article>
      <article class="metric">
        <span class="metric-label">SHARE OF SWAP POOLS</span>
        <strong>{latestMetrics.trackedSharePercent === null ? '—' : `${latestMetrics.trackedSharePercent.toFixed(2)}%`}</strong>
        <small>pool liquidity of {formatPolTrackerUsd(latestMetrics.swapPoolTvlUsd, true)} available TVL · {fullDate(latestMetrics.day)}</small>
      </article>
      <article class="metric">
        <span class="metric-label">EXOGENOUS ASSETS</span>
        <strong>{formatPolTrackerUsd(latestMetrics.exogenousUsd, true)}</strong>
        <small>external asset legs only · excludes RUNE &amp; TCY · {fullDate(latestMetrics.day)}</small>
      </article>
    </section>

    <section class="metric-grid metric-grid--lanes" aria-label="Latest POL TVL holdings by lane">
      <article class="metric metric--lane" style="--lane-color:#5588cc">
        <span class="metric-label">SYNTH BACKING</span>
        <strong>{formatPolTrackerUsd(latest?.synthBackingUsd, true)}</strong>
        <small>synth-unit pool share</small>
      </article>
      <article class="metric metric--lane" style="--lane-color:#d4a017">
        <span class="metric-label">TREASURY LOCKED LP</span>
        <strong>{formatPolTrackerUsd(latest?.treasuryTotalUsd, true)}</strong>
        <small>locked module position</small>
      </article>
      <article class="metric metric--lane" style="--lane-color:#00cc66">
        <span class="metric-label">RESERVE POL</span>
        <strong>{formatPolTrackerUsd(latest?.reservePolUsd, true)}</strong>
        <small>{formatPolTrackerRune(latest?.reservePolRune)} legacy-module gross</small>
      </article>
      <article class="metric metric--lane" style="--lane-color:#ff8a3d">
        <span class="metric-label">SYSTEM INCOME POL{currentSystemIncomePol ? ' · LIVE' : ''}</span>
        <strong>{formatPolTrackerUsd(systemIncomePolUsd, true)}</strong>
        <small>{formatPolTrackerRune(systemIncomePolRune)} · full two-sided position</small>
      </article>
      <article class="metric metric--lane metric--tcy" style="--lane-color:#2dd4bf">
        <span class="metric-label">PROTOCOL-OWNED TCY{currentProtocolOwnedTcy ? ' · LIVE' : ''}</span>
        <strong>{formatPolTrackerUsd(protocolOwnedTcyUsd, true)}</strong>
        <small>
          {formatPolTrackerTcy(protocolOwnedTcyAmount)}{protocolOwnedTcySupplyShare === null ? '' : ` · ${protocolOwnedTcySupplyShare.toFixed(2)}% supply`} · not Treasury
        </small>
      </article>
    </section>

    <div class="range-bar">
      <span>WINDOW</span>
      {#each POL_TRACKER_RANGES as range}
        <button class:active={rangeId === range.id} aria-pressed={rangeId === range.id} on:click={() => setRange(range.id)}>{range.label}</button>
      {/each}
      <button aria-label="Zoom in" on:click={() => chartHost?.zoomBy(0.65)}>[+]</button>
      <button aria-label="Zoom out" on:click={() => chartHost?.zoomBy(1.5)}>[−]</button>
      <span class="zoom-hint">DRAG TO ZOOM · DOUBLE-CLICK RESET</span>
      {#if isZoomed}
        <span class="zoom-window">{axisDate(rows[0]?.day)} — {axisDate(rows.at(-1)?.day)}</span>
        <button class="zoom-reset" on:click={resetZoom}>[R] RESET</button>
      {/if}
      <span class="selected-day">CURSOR {fullDate(selected?.day)}</span>
    </div>

    <section class="chart-panel">
      <div class="panel-heading">
        <div>
          <span class="prompt">$ plot</span>
          <h2>{chartGroup.title}</h2>
          <p>{chartGroup.description}</p>
        </div>
        <div class="legend" aria-label={`${chartGroup.title} cursor values`}>
          {#each POL_TRACKER_SERIES as series}
            <button class="legend-item" aria-pressed={!hiddenSeries.includes(series.id)} on:click={() => hiddenSeries = hiddenSeries.includes(series.id) ? hiddenSeries.filter(id => id !== series.id) : [...hiddenSeries, series.id]}>
              <span class="swatch" style={`--series-color:${series.color}`}></span>
              {series.label}
              <b>{formatPolTrackerUsd(series.value(selected), true)}</b>
            </button>
          {/each}
        </div>
      </div>

      <div class="chart-canvas">
        <TimeSeriesChart bind:this={chartHost} points={rangeRows} historyPoints={dashboard.daily} options={{ hidden: hiddenSeries }} onHiddenChange={ids => hiddenSeries = ids} buildOption={buildPolTrackerOption}
          {zoomWindow} onZoom={zoomChanged} onHover={(day) => hoveredDay = day}
          hasData={rangeRows.length > 0} {loading} height="320px" narrowHeight="300px"
          ariaLabel={chartGroup.title + ' daily stacked USD area chart. Drag horizontally to zoom; double-click to reset.'} />
      </div>
      <div class="inspect-day">
        <label for="pol-tvl-day">INSPECT UTC DAY</label>
        <select id="pol-tvl-day" bind:value={inspectedDay} on:change={() => hoveredDay = null}>
          <option value="">Latest visible day</option>
          {#each rows as row}
            <option value={row.day}>{row.day}</option>
          {/each}
        </select>
        <span>{fullDate(selected?.day)}</span>
        <span>TOTAL</span>
        <strong>{formatPolTrackerUsd(displayedTotal, true)}</strong>
      </div>
    </section>

    <section class="tcy-panel" class:tcy-panel--collapsed={tcyCollapsed} aria-label="Protocol-owned TCY accounting breakdown">
      <button
        type="button"
        class="panel-heading tcy-panel-heading tcy-panel-toggle"
        aria-expanded={!tcyCollapsed}
        aria-controls="pol-tcy-panel-body"
        on:click={toggleTcyCollapsed}
      >
        <span class="tcy-heading-copy">
          <span class="prompt">$ inspect --tcy-protocol-owned</span>
          <span class="tcy-heading-title">Protocol-Owned TCY (Non-Treasury)</span>
          <span class="tcy-heading-desc">Surplus TCY held by the <code>tcy_claim</code> module above outstanding creditor claim entitlements — excludes Treasury TCY.</span>
        </span>
        <span class="tcy-header-actions">
          {#if tcyCollapsed}
            <span class="tcy-collapsed-summary">
              {formatPolTrackerTcy(protocolOwnedTcyAmount)} · {formatPolTrackerUsd(protocolOwnedTcyUsd, true)}{protocolOwnedTcySupplyShare === null ? '' : ` · ${protocolOwnedTcySupplyShare.toFixed(2)}% supply`}
            </span>
          {/if}
          <span class="row-count">
            TCY_CLAIM · {tcyModuleShort}{currentProtocolOwnedTcy ? ' · LIVE' : ''}
          </span>
          <span class="collapse-btn" aria-hidden="true">
            [{tcyCollapsed ? '+' : '−'}] {tcyCollapsed ? 'expand' : 'collapse'}
          </span>
        </span>
      </button>

      {#if !tcyCollapsed}
        <div id="pol-tcy-panel-body">
          <div class="tcy-breakdown-grid">
            <article class="tcy-stat tcy-stat--primary">
              <span class="metric-label">PROTOCOL-OWNED SURPLUS</span>
              <strong>{formatPolTrackerTcy(protocolOwnedTcyAmount)}</strong>
              <small>
                {formatPolTrackerUsd(protocolOwnedTcyUsd, false)} @ {formatPolTrackerPrice(protocolOwnedTcyPriceUsd)}
                {protocolOwnedTcySupplyShare === null ? '' : ` · ${protocolOwnedTcySupplyShare.toFixed(2)}% of 210M supply`}
              </small>
            </article>
            <article class="tcy-stat">
              <span class="metric-label">TCY_CLAIM MODULE BALANCE</span>
              <strong>{formatPolTrackerTcy(tcyClaimModuleTcy)}</strong>
              <small>total TCY currently held by tcy_claim</small>
            </article>
            <article class="tcy-stat">
              <span class="metric-label">UNCLAIMED CREDITOR BACKING</span>
              <strong>{formatPolTrackerTcy(tcyUnclaimedClaimerTcy)}</strong>
              <small>outstanding tcy_claimers liability (deducted)</small>
            </article>
            <article class="tcy-stat">
              <span class="metric-label">PENDING SWAP FLOAT</span>
              <strong>{formatPolTrackerRune(tcyPendingRune)}</strong>
              <small>RUNE awaiting claimingSwapRuneToTCY</small>
            </article>
          </div>

          <div class="tcy-chart-section">
            <div class="panel-heading tcy-chart-heading">
              <div>
                <span class="prompt">$ plot --tcy-claim-deposits</span>
                <h3>Daily Protocol TCY Added &amp; Cumulative Balance</h3>
                <p>Daily <code>claimingSwapRuneToTCY</code> additions split by staking payout vs. <code>THOR.TCY</code> swap fees (stacked bars) with cumulative TCY overlaid (line).</p>
              </div>
              <div class="legend" aria-label="Protocol-owned TCY chart cursor values">
                <button
                  type="button"
                  class="legend-item"
                  aria-pressed={!tcyHiddenSeries.includes('payout')}
                  on:click={() => tcyHiddenSeries = tcyHiddenSeries.includes('payout')
                    ? tcyHiddenSeries.filter(id => id !== 'payout')
                    : [...tcyHiddenSeries, 'payout']}
                >
                  <span class="swatch" style={`--series-color:${POL_TRACKER_TCY_FLOW_SERIES[0].color}`}></span>
                  PAYOUT
                  <b>{formatPolTrackerTcy(tcySelectedRow?.payoutTcy)}</b>
                </button>
                <button
                  type="button"
                  class="legend-item"
                  aria-pressed={!tcyHiddenSeries.includes('swap_fee')}
                  on:click={() => tcyHiddenSeries = tcyHiddenSeries.includes('swap_fee')
                    ? tcyHiddenSeries.filter(id => id !== 'swap_fee')
                    : [...tcyHiddenSeries, 'swap_fee']}
                >
                  <span class="swatch" style={`--series-color:${POL_TRACKER_TCY_FLOW_SERIES[1].color}`}></span>
                  SWAP FEES
                  <b>{formatPolTrackerTcy(tcySelectedRow?.swapFeeTcy)}</b>
                </button>
                <button
                  type="button"
                  class="legend-item"
                  aria-pressed={!tcyHiddenSeries.includes('cumulative')}
                  on:click={() => tcyHiddenSeries = tcyHiddenSeries.includes('cumulative')
                    ? tcyHiddenSeries.filter(id => id !== 'cumulative')
                    : [...tcyHiddenSeries, 'cumulative']}
                >
                  <span class="swatch swatch--line" style={`--series-color:${POL_TRACKER_TCY_FLOW_SERIES[2].color}`}></span>
                  CUMULATIVE TCY
                  <b>{formatPolTrackerTcy(tcySelectedRow?.cumulativeTcy)}</b>
                </button>
              </div>
            </div>

            <div class="range-bar tcy-range-bar">
              <span>WINDOW</span>
              {#each TCY_FLOW_RANGES as range}
                <button
                  type="button"
                  class:active={tcyRangeId === range.id}
                  aria-pressed={tcyRangeId === range.id}
                  on:click={() => setTcyRange(range.id)}
                >
                  {range.label}
                </button>
              {/each}
              <button type="button" aria-label="Zoom in TCY chart" on:click={() => tcyChartHost?.zoomBy(0.65)}>[+]</button>
              <button type="button" aria-label="Zoom out TCY chart" on:click={() => tcyChartHost?.zoomBy(1.5)}>[−]</button>
              <span class="zoom-hint">DRAG TO ZOOM · DOUBLE-CLICK RESET</span>
              {#if tcyIsZoomed}
                <span class="zoom-window">{axisDate(tcyVisibleRows[0]?.day)} — {axisDate(tcyVisibleRows.at(-1)?.day)}</span>
                <button type="button" class="zoom-reset" on:click={resetTcyZoom}>[R] RESET</button>
              {/if}
              <span class="selected-day">CURSOR {fullDate(tcySelectedRow?.day)}</span>
            </div>

            <div class="chart-canvas">
              <TimeSeriesChart
                bind:this={tcyChartHost}
                points={tcyRangeRows}
                historyPoints={tcyAllRows}
                options={{ hidden: tcyHiddenSeries }}
                onHiddenChange={ids => tcyHiddenSeries = ids}
                buildOption={buildProtocolOwnedTcyOption}
                zoomWindow={tcyZoomWindow}
                onZoom={tcyZoomChanged}
                onHover={(day) => tcyHoveredDay = day}
                hasData={tcyRangeRows.length > 0}
                {loading}
                height="290px"
                narrowHeight="260px"
                emptyText="No multi-day protocol-owned TCY history is stored yet."
                ariaLabel="Daily protocol-owned TCY added bars with cumulative TCY line overlay. Drag horizontally to zoom; double-click to reset."
              />
            </div>

            {#if tcyFlowSummary.observedDays > 0}
              <div class="tcy-flow-summary">
                <span>RANGE ADDED <strong>{formatPolTrackerTcy(tcyFlowSummary.windowAddedTcy)}</strong>{#if tcyFlowSummary.windowAddedUsd !== null} ({formatPolTrackerUsd(tcyFlowSummary.windowAddedUsd, true)}){/if}</span>
                {#if tcyFlowSummary.windowPayoutTcy !== null}
                  <span>PAYOUT <strong class="tcy-val-payout">{formatPolTrackerTcy(tcyFlowSummary.windowPayoutTcy)}</strong>{#if tcyFlowSummary.payoutSharePercent !== null} ({tcyFlowSummary.payoutSharePercent.toFixed(1)}%){/if}</span>
                {/if}
                {#if tcyFlowSummary.windowSwapFeeTcy !== null}
                  <span>SWAP FEES <strong class="tcy-val-swap-fee">{formatPolTrackerTcy(tcyFlowSummary.windowSwapFeeTcy)}</strong>{#if tcyFlowSummary.swapFeeSharePercent !== null} ({tcyFlowSummary.swapFeeSharePercent.toFixed(1)}%){/if}</span>
                {/if}
                <span>DAILY AVG <strong>{formatPolTrackerTcy(tcyFlowSummary.avgDailyAddedTcy)}/d</strong></span>
                <span>OBSERVED <strong>{tcyFlowSummary.observedDays}d</strong></span>
              </div>
            {/if}
          </div>

          <p class="tcy-boundary-note">
            ACCOUNTING BOUNDARY · Sourced from <code>/thorchain/tcy_protocol_owned</code> (<code>tcy_claim</code> balance minus <code>sum(tcy_claimers)</code>). Accumulated via daily <code>claimingSwapRuneToTCY</code> swaps. Excludes Treasury TCY (<code>…h08k</code> &amp; Treasury Vultisig), user-staked TCY (<code>tcy_stake</code>), and <code>THOR.TCY</code> pool depth (<code>asgard</code>).
          </p>
        </div>
      {/if}
    </section>

    <section class="table-panel">
      <div class="panel-heading">
        <div>
          <span class="prompt">$ inspect --latest --by-pool</span>
          <h2>Latest pool breakdown</h2>
          <p>Only pools with synth backing, a locked Treasury position, or either form of POL are shown.</p>
        </div>
        <span class="row-count">{relevantPools.length} POOLS</span>
      </div>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>POOL</th>
              <th>SYNTH BACKING</th>
              <th>TREASURY LOCKED LP</th>
              <th>RESERVE POL</th>
              <th>SYSTEM INCOME POL</th>
            </tr>
          </thead>
          <tbody>
            {#each relevantPools as pool}
              <tr>
                <td><strong>{pool.asset}</strong><small>{pool.status}</small></td>
                <td>{formatPolTrackerUsd(pool.synthBackingUsd, true)}</td>
                <td>{formatPolTrackerUsd(pool.treasuryTotalUsd, true)}</td>
                <td>
                  {formatPolTrackerUsd(pool.reservePolUsd, true)}
                  <small>{formatPolTrackerRune(pool.reservePolRune)}</small>
                </td>
                <td>
                  {formatPolTrackerUsd(pool.systemIncomePolUsd, true)}
                  <small>{formatPolTrackerRune(pool.systemIncomePolRune)}</small>
                </td>
              </tr>
            {:else}
              <tr><td colspan="5" class="empty">No per-pool observation is available yet.</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </section>

    <section class="method-panel">
      <span class="prompt">$ methodology --accounting-boundaries</span>
      <p>
        All lanes use one historical block per completed UTC day. Synth backing is the pool share
        attributable to outstanding synth units. The tooltip total is the arithmetic sum of the five
        shaded areas: synth backing, Treasury locked LP, legacy Reserve POL, the independently
        valued System Income POL position, and protocol-owned TCY (when observed; pre-archive heights
        between TCY launch and archive retention remain explicit gaps). RUNEPool ownership shares are absent.
      </p>
      <p>
        Protocol-owned TCY tracks only the <code>tcy_claim</code> module surplus above outstanding
        <code>tcy_claimers</code> liabilities, valued at the same-height <code>THOR.TCY</code> TOR price.
        Treasury TCY allocations and Treasury Vultisig TCY stakes are excluded. Swap-pool share compares
        only pool-deployed tracked liquidity with both sides of all available external swap pools at the
        same height. Exogenous assets include only the external asset legs of those pool positions,
        excluding native RUNE and TCY.
      </p>
      <p class="source-line">TREASURY MODULE · …6r2p &nbsp;|&nbsp; LEGACY RESERVE · …xtxt &nbsp;|&nbsp; SYSTEM INCOME · POL_RESERVE &nbsp;|&nbsp; PROTOCOL TCY · TCY_CLAIM ({tcyModuleShort}) &nbsp;|&nbsp; PRICES · SAME-HEIGHT TOR &nbsp;|&nbsp; GAPS · NEVER INTERPOLATED</p>
    </section>
  {/if}
</main>

<style>
  .pol-shell {
    max-width: 1500px;
    margin: 0 auto;
    padding: 28px 24px 72px;
    color: #e8e8e8;
    font-family: 'JetBrains Mono', monospace;
  }

  .terminal-header, .panel-heading, .range-bar, .header-state, .legend-item {
    display: flex;
    align-items: center;
  }

  .terminal-header {
    justify-content: space-between;
    gap: 24px;
    padding-bottom: 18px;
    border-bottom: 1px solid #333;
    margin-bottom: 16px;
  }

  .eyebrow, .prompt { color: #00cc66; }
  .eyebrow, .subtitle, .panel-heading p, .metric small, .source-line { margin: 0; font-size: 11px; }
  h1 { margin: 5px 0; font-size: clamp(26px, 4vw, 42px); letter-spacing: .08em; }
  h2 { margin: 4px 0; font-size: 15px; text-transform: uppercase; letter-spacing: .05em; }
  .subtitle, .panel-heading p, .metric small, .source-line { color: #888; }

  .header-state { gap: 8px; font-size: 11px; letter-spacing: .08em; }
  .state-dot { width: 7px; height: 7px; background: #00cc66; box-shadow: 0 0 8px rgba(0, 204, 102, .5); }
  .state-dot.stale { background: #d4a017; box-shadow: none; }
  button { font: inherit; }
  .refresh, .range-bar button {
    border: 1px solid #333;
    background: #080808;
    color: #c8c8c8;
    cursor: pointer;
  }
  .refresh { padding: 7px 9px; margin-left: 8px; font-size: 10px; }
  button:hover, .range-bar button.active { border-color: #00cc66; color: #00cc66; }
  button:disabled { cursor: wait; opacity: .6; }

  .metric-grid {
    display: grid;
    border-left: 1px solid #1a1a1a;
    border-top: 1px solid #1a1a1a;
    margin: 16px 0 0;
  }
  .metric-grid--summary {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .metric-grid--lanes {
    grid-template-columns: repeat(5, minmax(0, 1fr));
    margin-top: 0;
    margin-bottom: 16px;
    border-top: 0;
  }
  .metric { min-height: 98px; padding: 15px; border-right: 1px solid #1a1a1a; border-bottom: 1px solid #1a1a1a; background: #0a0a0a; }
  .metric--lane { box-shadow: inset 0 2px 0 var(--lane-color, #1a1a1a); }
  .metric-label { display: block; color: #b4b4b4; font-size: 10px; letter-spacing: .08em; }
  .metric strong { display: block; margin: 10px 0 4px; font-size: clamp(18px, 1.9vw, 26px); font-weight: 500; color: #fff; }
  .metric--total {
    border-right-color: rgba(0, 204, 102, .45);
    border-bottom-color: rgba(0, 204, 102, .45);
    background: rgba(0, 204, 102, .08);
    box-shadow: inset 3px 0 0 #00cc66;
  }
  .metric--total .metric-label, .metric--total strong { color: #00cc66; }
  .metric--total small { color: #9ce0bc; }
  .metric--tcy strong { color: #2dd4bf; }

  .tcy-panel {
    border: 1px solid #1a1a1a;
    background: #080808;
    margin-top: 12px;
  }
  .tcy-panel-toggle {
    width: 100%;
    border: 0;
    border-bottom: 1px solid #1a1a1a;
    background: transparent;
    color: inherit;
    text-align: left;
    cursor: pointer;
    transition: background-color 120ms ease;
  }
  .tcy-panel-toggle:hover {
    background: #0d0d0d;
    border-color: #1a1a1a;
    color: #e8e8e8;
  }
  .tcy-panel-toggle:focus-visible {
    outline: 1px solid #00cc66;
    outline-offset: -1px;
  }
  .tcy-panel--collapsed .tcy-panel-heading { border-bottom: 0; }
  .tcy-heading-copy {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
  }
  .tcy-heading-title {
    display: block;
    margin: 4px 0;
    font-size: 15px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: .05em;
    color: #e8e8e8;
  }
  .tcy-heading-desc {
    display: block;
    margin: 0;
    font-size: 11px;
    color: #888;
  }
  .tcy-header-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 10px;
  }
  .tcy-collapsed-summary {
    color: #2dd4bf;
    font-size: 11px;
    font-weight: 500;
    padding: 3px 8px;
    border: 1px solid rgba(45, 212, 191, .35);
    background: rgba(45, 212, 191, .08);
  }
  .collapse-btn {
    border: 1px solid #333;
    background: #080808;
    color: #c8c8c8;
    padding: 5px 9px;
    font-size: 10px;
    letter-spacing: .04em;
    white-space: nowrap;
  }
  .tcy-panel-toggle:hover .collapse-btn,
  .tcy-panel-toggle:focus-visible .collapse-btn {
    border-color: #00cc66;
    color: #00cc66;
  }
  .tcy-panel code, .method-panel code {
    color: #2dd4bf;
    background: #111;
    border: 1px solid #1f1f1f;
    padding: 0 4px;
    font-size: 10px;
  }
  .tcy-breakdown-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border-bottom: 1px solid #1a1a1a;
  }
  .tcy-stat {
    padding: 14px 15px;
    border-right: 1px solid #1a1a1a;
    background: #0a0a0a;
  }
  .tcy-stat:last-child { border-right: 0; }
  .tcy-stat strong {
    display: block;
    margin: 8px 0 4px;
    font-size: clamp(16px, 1.6vw, 22px);
    font-weight: 500;
    color: #fff;
  }
  .tcy-stat small { display: block; color: #b4b4b4; font-size: 11px; }
  .tcy-stat--primary {
    background: rgba(45, 212, 191, .07);
    box-shadow: inset 3px 0 0 #2dd4bf;
  }
  .tcy-stat--primary strong { color: #2dd4bf; }
  .tcy-chart-section {
    border-bottom: 1px solid #1a1a1a;
  }
  .tcy-chart-heading h3 {
    margin: 4px 0;
    font-size: 13px;
    text-transform: uppercase;
    letter-spacing: .05em;
    color: #fff;
  }
  .tcy-range-bar {
    padding: 8px 15px;
    border-bottom: 1px solid #141414;
  }
  .tcy-flow-summary {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 20px;
    padding: 10px 15px;
    border-top: 1px solid #141414;
    font-size: 11px;
    color: #888;
  }
  .tcy-flow-summary strong { color: #e8e8e8; font-weight: 500; }
  .tcy-flow-summary .tcy-val-payout { color: #2dd4bf; }
  .tcy-flow-summary .tcy-val-swap-fee { color: #78b0ff; }
  .tcy-boundary-note {
    margin: 0;
    padding: 11px 15px;
    font-size: 11px;
    line-height: 1.55;
    color: #b4b4b4;
  }

  .range-bar { flex-wrap: wrap; gap: 6px; padding: 10px 0; color: #777; font-size: 10px; }
  .range-bar button { min-width: 48px; padding: 6px 9px; font-size: 10px; }
  .zoom-hint { margin-left: auto; color: #777; }
  .zoom-window { color: #d8d8d8; }
  .range-bar .zoom-reset { color: #00cc66; border-color: rgba(0, 204, 102, .45); }
  .selected-day { color: #c8c8c8; }

  .chart-panel, .table-panel, .method-panel { border: 1px solid #1a1a1a; background: #080808; margin-top: 12px; }
  .panel-heading { justify-content: space-between; gap: 18px; padding: 13px 15px; border-bottom: 1px solid #1a1a1a; }
  .legend { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
  .legend-item { gap: 7px; padding: 6px 8px; border: 1px solid #262626; color: #aaa; font-size: 11px; }
  .legend-item { cursor: pointer; background: transparent; font-family: var(--term-font-mono); }
  .legend-item[aria-pressed=false] { opacity: .5; text-decoration: line-through; }
  .legend-item:focus-visible { outline: 1px solid var(--term-accent); outline-offset: 2px; }
  .legend-item b { color: #e8e8e8; font-weight: 500; }
  .swatch { width: 14px; height: 7px; background: var(--series-color); opacity: .72; }
  .swatch--line { height: 2px; opacity: 1; }
  .chart-canvas { min-width: 0; padding: 4px 8px 0; }
  .inspect-day { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 10px 15px; font-size: 11px; color: var(--term-text-3); }
  .inspect-day select { max-width: 100%; border: 1px solid var(--term-border); background: var(--term-surface); color: var(--term-text-body); font: inherit; padding: 5px; }
  .inspect-day strong { color: var(--term-accent); }

  .table-scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 11px; }
  th, td { padding: 11px 14px; text-align: right; border-bottom: 1px solid #141414; white-space: nowrap; }
  th { color: #777; font-size: 9px; font-weight: 500; letter-spacing: .08em; }
  th:first-child, td:first-child { text-align: left; }
  td strong, td small { display: block; }
  td small { margin-top: 3px; color: #666; font-size: 9px; }
  tbody tr:hover { background: #0d0d0d; }
  .row-count { color: #777; font-size: 10px; }
  .empty { padding: 28px; text-align: center !important; color: #777; }

  .method-panel { padding: 15px; font-size: 11px; line-height: 1.65; }
  .method-panel p { max-width: 1100px; margin: 8px 0 0; color: #aaa; }
  .method-panel .source-line { color: #666; }

  @media (max-width: 900px) {
    .pol-shell { padding: 18px 12px 56px; }
    .terminal-header, .panel-heading { align-items: flex-start; flex-direction: column; }
    th:first-child, td:first-child:not([colspan]) {
      position: sticky;
      left: 0;
      z-index: 1;
      background: var(--term-surface);
      box-shadow: 1px 0 var(--term-border);
    }
    .metric-grid--summary { grid-template-columns: 1fr; }
    .metric-grid--lanes { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .tcy-breakdown-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .tcy-stat { border-bottom: 1px solid #1a1a1a; }
    .tcy-header-actions { justify-content: flex-start; }
    .legend { justify-content: flex-start; }
  }

  @media (max-width: 520px) {
    .metric { min-height: 0; padding: 10px; }
    .metric strong { font-size: clamp(16px, 4.8vw, 21px); }
    .range-bar button, .refresh, .collapse-btn { min-height: 40px; }
    .zoom-hint, .selected-day { display: none; }
    .range-bar .zoom-reset { margin-left: auto; }
    .header-state { width: 100%; justify-content: space-between; }
  }

  @media (max-width: 359px) {
    .metric-grid { grid-template-columns: 1fr; }
  }
</style>
