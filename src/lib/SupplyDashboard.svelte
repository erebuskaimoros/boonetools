<script>
  import { onDestroy, onMount } from 'svelte';
  import { subscribeLiveStream } from './api/chain-stream.js';
  import TimeSeriesChart from './charts/TimeSeriesChart.svelte';
  import CurrencySwitch from './components/terminal/CurrencySwitch.svelte';
  import TerminalAlert from './components/terminal/TerminalAlert.svelte';
  import { fetchSupplyDashboard } from './supply/api.js';
  import { buildSupplyCexOption, buildSupplyCompositionOption } from './supply/charts.js';
  import {
    SUPPLY_CEX_CHART_EXCHANGES,
    SUPPLY_RANGES,
    formatSignedAmount,
    formatSignedDelta,
    formatSupplyAmount,
    formatSupplyPct,
    formatSupplyPrice,
    formatSupplyRune,
    formatSupplyUsd,
    normalizeSupplyPayload,
    selectSupplyRange,
    shortAddress,
    summarizeCexFlow,
    summarizeSupplyRangeDeltas,
    supplyCexRowTotal,
    supplyMetricInUnit,
    supplyRowTotal
  } from './supply/model.js';

  const REFRESH_MS = 5 * 60 * 1000;
  const SUPPLY_LIVE_MODEL = 'rune-supply:v2';
  const CEX_COLLAPSED_STORAGE_KEY = 'boonetools:supply:cex-collapsed:v1';

  function readCexCollapsedPreference() {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(CEX_COLLAPSED_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function writeCexCollapsedPreference(collapsed) {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(CEX_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
    } catch {
      // Ignore blocked storage.
    }
  }

  let payload = null;
  let loading = true;
  let refreshing = false;
  let loadError = '';
  let unit = 'rune';

  // Primary supply composition chart state
  let rangeId = 'all';
  let chartHost;
  let hiddenSeries = [];
  let hoveredDay = null;
  let inspectedDay = '';
  let zoomWindow = null;

  // CEX panel state
  let cexCollapsed = readCexCollapsedPreference();
  let cexRangeId = 'all';
  let cexChartHost;
  let cexHiddenSeries = [];
  let cexHoveredDay = null;
  let cexZoomWindow = null;
  /** @type {Record<string, boolean>} */
  let expandedExchanges = {};
  let refreshTimer;
  let liveStream;

  $: dashboard = normalizeSupplyPayload(payload || {});
  $: current = dashboard.current;
  $: usdAvailable = current?.runePriceUsd !== null && current?.runePriceUsd !== undefined;

  // Supply composition chart rows
  $: rangeRows = selectSupplyRange(dashboard.daily, rangeId);
  $: rows = zoomWindow
    ? rangeRows.filter((row) => row.day >= zoomWindow.startDay && row.day <= zoomWindow.endDay)
    : rangeRows;
  $: isZoomed = Boolean(zoomWindow);
  $: selected = rows.find((row) => row.day === hoveredDay)
    || rows.find((row) => row.day === inspectedDay)
    || rows.at(-1)
    || null;
  $: displayedTotal = supplyRowTotal(selected, unit);
  $: rangeDeltas = summarizeSupplyRangeDeltas(rows, unit);

  // CEX chart rows
  $: cexRangeRows = selectSupplyRange(dashboard.daily, cexRangeId);
  $: cexVisibleRows = cexZoomWindow
    ? cexRangeRows.filter((row) => row.day >= cexZoomWindow.startDay && row.day <= cexZoomWindow.endDay)
    : cexRangeRows;
  $: cexIsZoomed = Boolean(cexZoomWindow);
  $: cexSelected = cexVisibleRows.find((row) => row.day === cexHoveredDay) || cexVisibleRows.at(-1) || null;
  $: cexDisplayedTotal = supplyCexRowTotal(cexSelected, unit);
  $: cexFlow = summarizeCexFlow(cexVisibleRows);
  $: binanceExchange = dashboard.exchanges.find((ex) => ex.id === 'binance') || null;
  $: activeExchangeCount = dashboard.exchanges.filter((ex) => ex.rune >= 100).length;

  // Headline conversions
  $: totalSupplyDisplay = formatSupplyAmount(
    supplyMetricInUnit(current?.totalSupplyRune, current, unit),
    unit,
    true
  );
  $: circulatingDisplay = formatSupplyAmount(
    supplyMetricInUnit(current?.circulatingRune, current, unit),
    unit,
    true
  );
  $: protocolLockedDisplay = formatSupplyAmount(
    supplyMetricInUnit(current?.protocolLockedRune, current, unit),
    unit,
    true
  );
  $: cexTotalDisplay = formatSupplyAmount(
    supplyMetricInUnit(current?.cexRune, current, unit),
    unit,
    true
  );
  $: burnRatePercent = current?.burnRateBps !== null && current?.burnRateBps !== undefined
    ? `${(current.burnRateBps / 100).toFixed(2)}%`
    : '—';

  onMount(() => {
    load({ forceRefresh: false });
    liveStream = subscribeLiveStream({
      models: [SUPPLY_LIVE_MODEL],
      onModelReady: (event) => {
        if (event?.model === SUPPLY_LIVE_MODEL && document.visibilityState === 'visible') {
          load({ forceRefresh: false, silent: true });
        }
      }
    });
    refreshTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        load({ forceRefresh: false, silent: true });
      }
    }, REFRESH_MS);
  });

  onDestroy(() => {
    clearInterval(refreshTimer);
    liveStream?.close?.();
  });

  async function load(options = {}) {
    if (refreshing) return;
    refreshing = true;
    if (!options.silent) loading = !payload;
    loadError = '';
    try {
      payload = await fetchSupplyDashboard({ forceRefresh: options.forceRefresh });
    } catch (error) {
      loadError = error?.message || 'RUNE supply history is unavailable.';
    } finally {
      loading = false;
      refreshing = false;
    }
  }

  function setRange(nextRange) {
    rangeId = nextRange;
    zoomChanged(null);
  }
  function zoomChanged(nextWindow) {
    zoomWindow = nextWindow;
    hoveredDay = null;
    inspectedDay = '';
  }
  function resetZoom() {
    chartHost?.resetZoom();
  }

  function toggleCexCollapsed() {
    cexCollapsed = !cexCollapsed;
    writeCexCollapsedPreference(cexCollapsed);
  }
  function setCexRange(nextRange) {
    cexRangeId = nextRange;
    cexZoomChanged(null);
  }
  function cexZoomChanged(nextWindow) {
    cexZoomWindow = nextWindow;
    cexHoveredDay = null;
  }
  function resetCexZoom() {
    cexChartHost?.resetZoom();
  }

  function toggleExchangeExpanded(exchangeId) {
    expandedExchanges = {
      ...expandedExchanges,
      [exchangeId]: !expandedExchanges[exchangeId]
    };
  }

  function toggleSeries(list, id) {
    return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
  }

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

  function explorerAddressUrl(address) {
    return `https://thorchain.net/address/${encodeURIComponent(address)}`;
  }

  function provenanceTag(source) {
    const text = String(source || '').toUpperCase();
    if (text.includes('DEFILLAMA')) return 'DEFILLAMA POR';
    if (text.includes('ROTATION')) return 'ON-CHAIN ROTATION';
    if (text.includes('SWEEP')) return 'ON-CHAIN SWEEP';
    if (text.includes('VIEWBLOCK')) return 'VIEWBLOCK';
    if (text.includes('INFOBOT')) return 'INFOBOT';
    return text || 'VERIFIED';
  }
</script>

<svelte:head>
  <title>RUNE Supply | BooneTools</title>
  <meta
    name="description"
    content="Daily THORChain RUNE supply composition: bonded, pooled, reserve, tracked CEX wallets, treasury, burn metrics, and historical stacked time series."
  />
</svelte:head>

<main class="supply-shell">
  <header class="terminal-header">
    <div>
      <p class="eyebrow">$ boonetools supply --from {dashboard.startDate || '2026-09-26'}</p>
      <h1>RUNE SUPPLY</h1>
      <p class="subtitle">
        Live bank supply, burn cap, and daily same-height distribution across modules, tracked CEX wallets, and Treasury.
      </p>
    </div>
    <div class="header-state">
      <CurrencySwitch
        {unit}
        {usdAvailable}
        ariaLabel="Display supply metrics and charts in US dollars"
        onChange={(nextUnit) => (unit = nextUnit)}
      />
      <span class="state-sep" aria-hidden="true">|</span>
      <span class:stale={dashboard.stale} class="state-dot"></span>
      <span>{loading ? 'SYNCING' : dashboard.stale ? 'STALE' : loadError ? 'ERROR' : 'LIVE'}</span>
      <button class="refresh" on:click={() => load({ forceRefresh: true })} disabled={refreshing}>
        [{refreshing ? '…' : 'R'}] REFRESH
      </button>
    </div>
  </header>

  {#if loadError}
    <TerminalAlert tone="err" tag="ERR">{loadError}</TerminalAlert>
  {:else if loading}
    <TerminalAlert tone="info" tag="SYNC">
      Loading live Cosmos bank balances and same-height daily supply archive…
    </TerminalAlert>
  {/if}

  {#if dashboard.warnings.length}
    <TerminalAlert tone="warn" tag="WRN">
      {dashboard.warnings[0]}{dashboard.warnings.length > 1 ? ` (+${dashboard.warnings.length - 1} more)` : ''}
    </TerminalAlert>
  {/if}

  {#if payload && current}
    <!-- TOP 3-UP SUMMARY GRID -->
    <section class="metric-grid metric-grid--summary" aria-label="RUNE supply headline summary">
      <article class="metric metric--total">
        <span class="metric-label">TOTAL SUPPLY · LIVE</span>
        <strong>{totalSupplyDisplay}</strong>
        <small>
          {#if unit === 'usd'}
            {formatSupplyRune(current.totalSupplyRune, true)} · Max {formatSupplyRune(current.maxSupplyRune, true)}
          {:else}
            Max {formatSupplyRune(current.maxSupplyRune, true)} · {formatSupplyPct(current.burnedFromCapRune, dashboard.originalSupplyRune, 1)} burned from 500M
          {/if}
        </small>
      </article>

      <article class="metric">
        <span class="metric-label">CIRCULATING SUPPLY</span>
        <strong>{circulatingDisplay}</strong>
        <small>
          {formatSupplyPct(current.circulatingRune, current.totalSupplyRune, 2)} of total · excludes Reserve
        </small>
      </article>

      <article class="metric">
        <span class="metric-label">PROTOCOL LOCKED</span>
        <strong>{protocolLockedDisplay}</strong>
        <small>
          {formatSupplyPct(current.protocolLockedRune, current.circulatingRune, 2)} of circulating · Bonded + Pooled
        </small>
      </article>
    </section>

    <!-- 6-LANE NON-OVERLAPPING SUPPLY COMPOSITION GRID -->
    <section class="metric-grid metric-grid--lanes" aria-label="RUNE supply breakdown by holder lane">
      <article class="metric metric--lane" style="--lane-color:#5588cc">
        <span class="metric-label">BONDED</span>
        <strong>{formatSupplyAmount(supplyMetricInUnit(current.bondedRune, current, unit), unit, true)}</strong>
        <small>
          {formatSupplyPct(current.bondedRune, current.circulatingRune, 2)} of circ. ·
          <a href="/bond-providers" class="inline-link">bond providers →</a>
        </small>
      </article>

      <article class="metric metric--lane" style="--lane-color:#00cc66">
        <span class="metric-label">POOLED</span>
        <strong>{formatSupplyAmount(supplyMetricInUnit(current.pooledRune, current, unit), unit, true)}</strong>
        <small>
          {formatSupplyPct(current.pooledRune, current.circulatingRune, 2)} of circ. ·
          <a href="/pool-analysis" class="inline-link">pool analysis →</a>
        </small>
      </article>

      <article class="metric metric--lane" style="--lane-color:#f2be36">
        <span class="metric-label">RESERVE (UNCIRC.)</span>
        <strong>{formatSupplyAmount(supplyMetricInUnit(current.reserveRune, current, unit), unit, true)}</strong>
        <small>
          {formatSupplyPct(current.reserveRune, current.totalSupplyRune, 2)} of total ·
          <a
            href={explorerAddressUrl('thor1dheycdevq39qlkxs2a6wuuzyn4aqxhve4qxtxt')}
            target="_blank"
            rel="noopener noreferrer"
            class="inline-link"
          >…xtxt ↗</a>
        </small>
      </article>

      <article class="metric metric--lane" style="--lane-color:#ff8a3d">
        <span class="metric-label">CEX WALLETS</span>
        <strong>{formatSupplyAmount(supplyMetricInUnit(current.cexRune, current, unit), unit, true)}</strong>
        <small>
          {formatSupplyPct(current.cexRune, current.circulatingRune, 2)} of circ. · {dashboard.coverage.tracked_wallet_count || 31} verified addrs
        </small>
      </article>

      <article class="metric metric--lane" style="--lane-color:#2dd4bf">
        <span class="metric-label">TREASURY</span>
        <strong>{formatSupplyAmount(supplyMetricInUnit(current.treasuryRune, current, unit), unit, true)}</strong>
        <small>
          {formatSupplyPct(current.treasuryRune, current.circulatingRune, 2)} of circ. · liquid RUNE ·
          <a href="/treasury" class="inline-link">treasury →</a>
        </small>
      </article>

      <article class="metric metric--lane" style="--lane-color:#8b949e">
        <span class="metric-label">OTHER WALLETS</span>
        <strong>{formatSupplyAmount(supplyMetricInUnit(current.otherWalletsRune, current, unit), unit, true)}</strong>
        <small>
          {formatSupplyPct(current.otherWalletsRune, current.circulatingRune, 2)} of circ. · self-custody &amp; untracked
        </small>
      </article>
    </section>

    <!-- BURN & CAP STRIP (LEGACY RUNE.TOOLS BURN METRICS) -->
    <section class="burn-strip" aria-label="RUNE burn and supply cap telemetry">
      <div class="burn-item burn-item--accent">
        <span>BURNED FROM 500M CAP</span>
        <strong>
          {formatSupplyAmount(supplyMetricInUnit(current.burnedFromCapRune, current, unit), unit, true)}
        </strong>
        <em>{formatSupplyPct(current.burnedFromCapRune, dashboard.originalSupplyRune, 2)}</em>
      </div>
      <div class="burn-item">
        <span>SYSTEM INCOME BURNED</span>
        <strong>
          {formatSupplyAmount(supplyMetricInUnit(current.systemIncomeBurnedRune, current, unit), unit, true)}
        </strong>
        <em>
          {burnRatePercent} of sys. income ·
          <a href="/burn-tracker" class="inline-link">burn tracker →</a>
        </em>
      </div>
      <div class="burn-item">
        <span>MAX SUPPLY CAP</span>
        <strong>{formatSupplyAmount(supplyMetricInUnit(current.maxSupplyRune, current, unit), unit, true)}</strong>
        <em>MAXRUNESUPPLY mimir</em>
      </div>
      <div class="burn-item">
        <span>SPOT RUNE PRICE</span>
        <strong>{formatSupplyPrice(current.runePriceUsd)}</strong>
        <em>
          {#if current.height}blk #{current.height.toLocaleString('en-US')}{:else}TOR oracle{/if}
        </em>
      </div>
    </section>

    <!-- PRIMARY STACKED TIME-SERIES CHART (POL-TVL PATTERN) -->
    <div class="range-bar">
      <span>WINDOW</span>
      {#each SUPPLY_RANGES as range}
        <button
          class:active={rangeId === range.id}
          aria-pressed={rangeId === range.id}
          on:click={() => setRange(range.id)}
        >{range.label}</button>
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

    <section class="chart-panel" aria-label="Daily RUNE supply composition stacked chart">
      <div class="panel-heading">
        <div>
          <span class="prompt">$ plot</span>
          <h2>Daily RUNE supply composition</h2>
        </div>
      </div>

      {#if rangeDeltas.items.length}
        <div class="range-delta-strip" aria-label="Net change per supply trend over selected window">
          <div class="range-delta-meta">
            <span>WINDOW NET DELTA</span>
            {#if rangeDeltas.startDay && rangeDeltas.endDay}
              <b>{axisDate(rangeDeltas.startDay)} → {axisDate(rangeDeltas.endDay)} ({rangeDeltas.dayCount}d)</b>
            {/if}
          </div>
          <div class="range-delta-grid">
            {#each rangeDeltas.items as item (item.id)}
              {@const isHidden = hiddenSeries.includes(item.id)}
              <button
                type="button"
                class="delta-card"
                class:delta-card--muted={isHidden}
                style={`--lane-color:${item.color}`}
                aria-pressed={!isHidden}
                title={`Click to ${isHidden ? 'show' : 'hide'} ${item.label} on the chart`}
                on:click={() => (hiddenSeries = toggleSeries(hiddenSeries, item.id))}
              >
                <span class="delta-label">{item.label}</span>
                <strong
                  class:tone-pos={item.delta > 0}
                  class:tone-neg={item.delta < 0}
                >
                  {formatSignedAmount(item.delta, unit)}
                </strong>
                <small>
                  {#if item.deltaPct !== null}
                    {item.deltaPct > 0 ? '+' : ''}{item.deltaPct.toFixed(1)}%
                  {:else}
                    —
                  {/if}
                  {#if item.startValue !== null && item.endValue !== null}
                    · {formatSupplyAmount(item.startValue, unit, true)} → {formatSupplyAmount(item.endValue, unit, true)}
                  {/if}
                </small>
              </button>
            {/each}
          </div>
        </div>
      {/if}

      <div class="chart-canvas">
        <TimeSeriesChart
          bind:this={chartHost}
          points={rangeRows}
          historyPoints={dashboard.daily}
          options={{ hidden: hiddenSeries, unit }}
          onHiddenChange={(ids) => (hiddenSeries = ids)}
          buildOption={buildSupplyCompositionOption}
          {zoomWindow}
          onZoom={zoomChanged}
          onHover={(day) => (hoveredDay = day)}
          hasData={rangeRows.length > 0}
          {loading}
          height="340px"
          narrowHeight="300px"
          ariaLabel="Daily RUNE supply composition stacked area chart. Drag horizontally to zoom; double-click to reset."
        />
      </div>

      <div class="inspect-day">
        <label for="supply-inspect-day">INSPECT UTC DAY</label>
        <select id="supply-inspect-day" bind:value={inspectedDay} on:change={() => (hoveredDay = null)}>
          <option value="">Latest visible day</option>
          {#each rows as row}
            <option value={row.day}>{row.day}</option>
          {/each}
        </select>
        <span>{fullDate(selected?.day)}</span>
        <span>TOTAL SUPPLY</span>
        <strong>{formatSupplyAmount(displayedTotal, unit, true)}</strong>
        {#if selected?.height}
          <span class="inspect-meta">blk #{selected.height.toLocaleString('en-US')}</span>
        {/if}
      </div>
    </section>

    <!-- COLLAPSIBLE TRACKED CEX HOLDINGS PANEL (CHART + PER-EXCHANGE WALLET TABLE) -->
    <section
      class="cex-panel"
      class:cex-panel--collapsed={cexCollapsed}
      aria-label="Tracked CEX RUNE holdings and wallet breakdown"
    >
      <button
        type="button"
        class="panel-heading cex-panel-heading cex-panel-toggle"
        aria-expanded={!cexCollapsed}
        aria-controls="supply-cex-panel-body"
        on:click={toggleCexCollapsed}
      >
        <div class="cex-heading-copy">
          <span class="prompt">$ inspect --cex-wallets</span>
          <span class="cex-heading-title">Tracked CEX RUNE Holdings</span>
          <span class="cex-heading-desc">
            Verified exchange wallets compiled from ViewBlock, thorchain.net, DefiLlama PoR, and on-chain cold sweeps.
          </span>
        </div>
        <div class="cex-header-actions">
          {#if cexCollapsed}
            <span class="cex-collapsed-summary">
              {cexTotalDisplay} · {formatSupplyPct(current.cexRune, current.circulatingRune, 2)} circ.
            </span>
          {/if}
          <span class="row-count">
            {activeExchangeCount} ACTIVE / {dashboard.exchanges.length} EXCHANGES · {dashboard.coverage.tracked_wallet_count || 31} WALLETS
          </span>
          <span class="collapse-btn">{cexCollapsed ? '[+] expand' : '[−] collapse'}</span>
        </div>
      </button>

      {#if !cexCollapsed}
        <div id="supply-cex-panel-body">
          <div class="cex-kpi-grid">
            <article class="cex-kpi cex-kpi--primary">
              <span class="metric-label">TRACKED CEX TOTAL · LIVE</span>
              <strong>{cexTotalDisplay}</strong>
              <small>
                {unit === 'usd'
                  ? formatSupplyRune(current.cexRune, true)
                  : formatSupplyUsd(supplyMetricInUnit(current.cexRune, current, 'usd'), true)}
              </small>
            </article>

            <article class="cex-kpi">
              <span class="metric-label">SHARE OF CIRCULATING</span>
              <strong>{formatSupplyPct(current.cexRune, current.circulatingRune, 2)}</strong>
              <small>{formatSupplyPct(current.cexRune, current.totalSupplyRune, 2)} of total supply</small>
            </article>

            <article class="cex-kpi">
              <span class="metric-label">VISIBLE WINDOW NET FLOW</span>
              <strong
                class:tone-pos={cexFlow.deltaRune > 0}
                class:tone-neg={cexFlow.deltaRune < 0}
              >
                {formatSignedDelta(cexFlow.deltaRune, current.runePriceUsd, unit)}
              </strong>
              <small>
                {#if cexFlow.startDay && cexFlow.endDay}
                  {axisDate(cexFlow.startDay)} → {axisDate(cexFlow.endDay)}
                  {#if cexFlow.deltaPct !== null}
                    · {cexFlow.deltaPct > 0 ? '+' : ''}{cexFlow.deltaPct.toFixed(1)}%
                  {/if}
                {:else}
                  archive window
                {/if}
              </small>
            </article>

            <article class="cex-kpi">
              <span class="metric-label">BINANCE DOMINANCE</span>
              <strong>{formatSupplyPct(binanceExchange?.rune, current.cexRune, 1)}</strong>
              <small>
                {formatSupplyAmount(supplyMetricInUnit(binanceExchange?.rune, current, unit), unit, true)} across {binanceExchange?.walletCount || 4} wallets
              </small>
            </article>
          </div>

          <div class="cex-chart-section">
            <div class="range-bar cex-range-bar">
              <span>CEX WINDOW</span>
              {#each SUPPLY_RANGES as range}
                <button
                  class:active={cexRangeId === range.id}
                  aria-pressed={cexRangeId === range.id}
                  on:click={() => setCexRange(range.id)}
                >{range.label}</button>
              {/each}
              <button aria-label="Zoom in CEX chart" on:click={() => cexChartHost?.zoomBy(0.65)}>[+]</button>
              <button aria-label="Zoom out CEX chart" on:click={() => cexChartHost?.zoomBy(1.5)}>[−]</button>
              {#if cexIsZoomed}
                <span class="zoom-window">{axisDate(cexVisibleRows[0]?.day)} — {axisDate(cexVisibleRows.at(-1)?.day)}</span>
                <button class="zoom-reset" on:click={resetCexZoom}>[R] RESET</button>
              {/if}
              <span class="selected-day">
                CURSOR {fullDate(cexSelected?.day)} · {formatSupplyAmount(cexDisplayedTotal, unit, true)}
              </span>
            </div>

            <div class="panel-heading cex-sub-heading">
              <div>
                <h3>Daily tracked CEX holdings by exchange</h3>
                <p>Same-height daily balances stacked across Binance, Kraken, KuCoin, Bybit, Bitget, Gate.io, and BloFin.</p>
              </div>
              <div class="legend" aria-label="CEX exchange cursor values">
                {#each SUPPLY_CEX_CHART_EXCHANGES as ex}
                  <button
                    class="legend-item"
                    aria-pressed={!cexHiddenSeries.includes(ex.id)}
                    on:click={() => (cexHiddenSeries = toggleSeries(cexHiddenSeries, ex.id))}
                  >
                    <span class="swatch" style={`--series-color:${ex.color}`}></span>
                    {ex.label}
                    <b>{formatSupplyAmount(supplyMetricInUnit(cexSelected?.cexByExchange?.[ex.id] ?? 0, cexSelected, unit), unit, true)}</b>
                  </button>
                {/each}
              </div>
            </div>

            <div class="chart-canvas">
              <TimeSeriesChart
                bind:this={cexChartHost}
                points={cexRangeRows}
                historyPoints={dashboard.daily}
                options={{ hidden: cexHiddenSeries, unit }}
                onHiddenChange={(ids) => (cexHiddenSeries = ids)}
                buildOption={buildSupplyCexOption}
                zoomWindow={cexZoomWindow}
                onZoom={cexZoomChanged}
                onHover={(day) => (cexHoveredDay = day)}
                hasData={cexRangeRows.length > 0}
                {loading}
                height="260px"
                narrowHeight="240px"
                ariaLabel="Daily tracked CEX RUNE holdings by exchange stacked area chart."
              />
            </div>
          </div>

          <!-- PER-EXCHANGE & VERIFIED WALLET BREAKDOWN TABLE -->
          <div class="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>EXCHANGE / VERIFIED WALLETS</th>
                  <th>BALANCE ({unit === 'usd' ? 'USD' : 'RUNE'})</th>
                  <th>{unit === 'usd' ? 'RUNE' : 'USD VALUE'}</th>
                  <th>% OF CEX</th>
                  <th>% OF CIRC.</th>
                  <th>30D FLOW</th>
                  <th>WALLETS</th>
                </tr>
              </thead>
              <tbody>
                {#each dashboard.exchanges as ex (ex.id)}
                  {@const isOpen = Boolean(expandedExchanges[ex.id])}
                  <tr
                    class="exchange-row"
                    class:exchange-row--inactive={ex.rune < 1}
                    on:click={() => toggleExchangeExpanded(ex.id)}
                  >
                    <td>
                      <button
                        type="button"
                        class="exchange-toggle"
                        aria-expanded={isOpen}
                        on:click|stopPropagation={() => toggleExchangeExpanded(ex.id)}
                      >
                        <span class="ex-expand-icon">{isOpen ? '▾' : '▸'}</span>
                        <span class="ex-dot" style={`background:${ex.color}`}></span>
                        <strong>{ex.name}</strong>
                      </button>
                    </td>
                    <td class="num-primary">
                      {formatSupplyAmount(unit === 'usd' ? ex.usd : ex.rune, unit, false)}
                    </td>
                    <td>
                      {unit === 'usd' ? formatSupplyRune(ex.rune, true) : formatSupplyUsd(ex.usd, true)}
                    </td>
                    <td>{formatSupplyPct(ex.rune, current.cexRune, 2)}</td>
                    <td>{formatSupplyPct(ex.rune, current.circulatingRune, 2)}</td>
                    <td
                      class:tone-pos={ex.change30dRune > 1}
                      class:tone-neg={ex.change30dRune < -1}
                    >
                      {ex.change30dRune !== null && Math.abs(ex.change30dRune) >= 1
                        ? formatSignedDelta(ex.change30dRune, current.runePriceUsd, unit)
                        : '—'}
                    </td>
                    <td>
                      <span class="wallet-count">{ex.activeWalletCount}/{ex.walletCount} active</span>
                    </td>
                  </tr>

                  {#if isOpen}
                    {#each ex.wallets as w (w.address)}
                      <tr class="wallet-subrow" class:wallet-subrow--zero={w.rune < 1}>
                        <td>
                          <div class="wallet-cell">
                            <span class="wallet-branch">└</span>
                            <span class="wallet-label">{w.label}</span>
                            <span class="role-badge">{w.role.toUpperCase()}</span>
                            <span class="source-badge">{provenanceTag(w.source)}</span>
                            <a
                              href={explorerAddressUrl(w.address)}
                              target="_blank"
                              rel="noopener noreferrer"
                              class="wallet-addr"
                              title={w.note ? `${w.address} — ${w.note}` : w.address}
                            >
                              {shortAddress(w.address)} ↗
                            </a>
                          </div>
                          {#if w.note}
                            <div class="wallet-note">{w.note}</div>
                          {/if}
                        </td>
                        <td>{formatSupplyAmount(unit === 'usd' ? w.usd : w.rune, unit, false)}</td>
                        <td>{unit === 'usd' ? formatSupplyRune(w.rune, true) : formatSupplyUsd(w.usd, true)}</td>
                        <td>{formatSupplyPct(w.rune, current.cexRune, 2)}</td>
                        <td>{formatSupplyPct(w.rune, current.circulatingRune, 2)}</td>
                        <td>—</td>
                        <td></td>
                      </tr>
                    {/each}
                  {/if}
                {/each}
              </tbody>
            </table>
          </div>
        </div>
      {/if}
    </section>

    <!-- METHODOLOGY & COVERAGE PANEL -->
    <section class="method-panel">
      <span class="prompt">$ methodology --supply-accounting</span>
      <p>
        Every daily point is a same-height Cosmos bank snapshot at the completed UTC day-end block
        (aligned with POL TVL day-end anchors). The six stacked supply lanes — <code>Bonded</code>,
        <code>Pooled</code>, <code>Reserve</code>, <code>CEX Wallets</code>, <code>Treasury</code>,
        and <code>Other Wallets</code> — are strictly non-overlapping and sum exactly to total bank
        RUNE supply. <code>Treasury</code> counts only liquid RUNE held in Treasury Vultisig wallets;
        Treasury locked LP RUNE already lives inside the Pool Module (<code>…67c0</code>) and is not
        double-counted.
      </p>
      <p>
        Tracked CEX coverage combines ViewBlock / thorchain.net labels, DefiLlama Proof-of-Reserves
        adapters (KuCoin, Bitget, Gate.io, Gate US, BloFin), and on-chain cold-wallet verification
        (<code>Binance Cold 2 · …v3hcn6</code>, which received 23.63M RUNE directly from
        <code>Binance Cold 1</code> on 2026-08-19 and sweeps exclusively to <code>Binance Hot</code>;
        and <code>Kraken Cold 1 · …8czxew</code>, which received 4.94M RUNE from
        <code>Kraken Legacy Cold</code> on 2025-09-18 alongside <code>Kraken Hot · …wghxm</code>
        and 5 exclusive Kraken vaults). Exchanges without published THORChain PoR wallets
        (e.g. OKX, MEXC, HTX, CoinEx, or rotated Crypto.com hot wallets) currently reside inside
        <code>Other Wallets</code>.
      </p>
      <p class="source-line">
        RESERVE · …xtxt &nbsp;|&nbsp; BOND · …ncsv &nbsp;|&nbsp; POOL · …67c0 &nbsp;|&nbsp; CEX · {dashboard.coverage.tracked_wallet_count || 31} VERIFIED WALLETS &nbsp;|&nbsp; ARCHIVE · FROM {dashboard.startDate || '2026-09-26'} &nbsp;|&nbsp; GAPS · NEVER INTERPOLATED
      </p>
    </section>
  {/if}
</main>

<style>
  .supply-shell {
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
  h1 { margin: 5px 0; font-size: clamp(26px, 4vw, 42px); letter-spacing: .08em; color: #fff; }
  h2 { margin: 4px 0; font-size: 15px; text-transform: uppercase; letter-spacing: .05em; color: #fff; }
  h3 { margin: 4px 0; font-size: 13px; text-transform: uppercase; letter-spacing: .05em; color: #fff; }
  .subtitle, .panel-heading p, .metric small, .source-line { color: #9c9c9c; }

  .header-state { gap: 8px; font-size: 11px; letter-spacing: .08em; flex-wrap: wrap; }
  .state-sep { color: #333; }
  .state-dot { width: 7px; height: 7px; border-radius: 999px; background: #00cc66; box-shadow: 0 0 8px rgba(0, 204, 102, .5); }
  .state-dot.stale { background: #d4a017; box-shadow: none; }

  button { font: inherit; }
  .refresh, .range-bar button {
    border: 1px solid #333;
    background: #080808;
    color: #c8c8c8;
    cursor: pointer;
  }
  .refresh { padding: 7px 9px; margin-left: 4px; font-size: 10px; }
  .refresh:hover, .range-bar button:hover, .range-bar button.active { border-color: #00cc66; color: #00cc66; }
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
    grid-template-columns: repeat(6, minmax(0, 1fr));
    margin-top: 0;
    border-top: 0;
  }
  .metric {
    min-height: 98px;
    padding: 15px;
    border-right: 1px solid #1a1a1a;
    border-bottom: 1px solid #1a1a1a;
    background: #0a0a0a;
  }
  .metric--lane { box-shadow: inset 0 2px 0 var(--lane-color, #1a1a1a); }
  .metric-label { display: block; color: #b4b4b4; font-size: 10px; letter-spacing: .08em; }
  .metric strong {
    display: block;
    margin: 10px 0 4px;
    font-size: clamp(17px, 1.7vw, 25px);
    font-weight: 600;
    color: #fff;
  }
  .metric--total {
    border-right-color: rgba(0, 204, 102, .45);
    border-bottom-color: rgba(0, 204, 102, .45);
    background: rgba(0, 204, 102, .08);
    box-shadow: inset 3px 0 0 #00cc66;
  }
  .metric--total .metric-label, .metric--total strong { color: #00cc66; }
  .metric--total small { color: #9ce0bc; }

  .inline-link { color: #00cc66; text-decoration: none; white-space: nowrap; }
  .inline-link:hover { text-decoration: underline; }

  /* Burn & cap telemetry strip */
  .burn-strip {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border: 1px solid #1a1a1a;
    border-top: 0;
    background: #070707;
    margin-bottom: 14px;
  }
  .burn-item {
    padding: 10px 15px;
    border-right: 1px solid #1a1a1a;
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 10px;
  }
  .burn-item:last-child { border-right: 0; }
  .burn-item span {
    width: 100%;
    font-size: 10px;
    letter-spacing: .08em;
    color: #9c9c9c;
  }
  .burn-item strong {
    font-size: 14px;
    font-weight: 600;
    color: #f0f0f0;
  }
  .burn-item--accent strong { color: #f2be36; }
  .burn-item em {
    font-style: normal;
    font-size: 11px;
    color: #888;
  }

  .range-bar { flex-wrap: wrap; gap: 6px; padding: 10px 0; color: #888; font-size: 10px; }
  .range-bar button { min-width: 48px; padding: 6px 9px; font-size: 10px; }
  .zoom-hint { margin-left: auto; color: #888; }
  .zoom-window { color: #d8d8d8; }
  .range-bar .zoom-reset { color: #00cc66; border-color: rgba(0, 204, 102, .45); }
  .selected-day { color: #c8c8c8; }

  .chart-panel, .cex-panel, .method-panel {
    border: 1px solid #1a1a1a;
    background: #080808;
    margin-top: 12px;
  }
  .panel-heading { justify-content: space-between; gap: 18px; padding: 13px 15px; border-bottom: 1px solid #1a1a1a; }
  .legend { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
  .legend-item {
    gap: 7px;
    padding: 6px 8px;
    border: 1px solid #262626;
    color: #bbb;
    font-size: 11px;
    cursor: pointer;
    background: transparent;
  }
  .legend-item:hover { border-color: #00cc66; color: #fff; }
  .legend-item[aria-pressed="false"] { opacity: .45; text-decoration: line-through; }
  .legend-item b { color: #e8e8e8; font-weight: 500; }
  .swatch { width: 14px; height: 7px; background: var(--series-color); opacity: .75; }

  .range-delta-strip {
    border-bottom: 1px solid #1a1a1a;
    background: #070707;
  }
  .range-delta-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 7px 15px;
    border-bottom: 1px solid #141414;
    font-size: 10px;
    letter-spacing: .08em;
    color: #888;
  }
  .range-delta-meta b {
    font-weight: 500;
    color: #c8c8c8;
  }
  .range-delta-grid {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
  }
  .delta-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    text-align: left;
    padding: 10px 12px;
    border: 0;
    border-right: 1px solid #141414;
    background: #090909;
    box-shadow: inset 0 2px 0 var(--lane-color, #1a1a1a);
    color: #e8e8e8;
    cursor: pointer;
    transition: background-color 120ms ease, opacity 120ms ease;
  }
  .delta-card:last-child { border-right: 0; }
  .delta-card:hover { background: #0f0f0f; }
  .delta-card--muted { opacity: .42; }
  .delta-label {
    font-size: 9px;
    letter-spacing: .08em;
    color: #b4b4b4;
  }
  .delta-card strong {
    margin: 5px 0 3px;
    font-size: clamp(13px, 1.25vw, 17px);
    font-weight: 600;
    color: #fff;
  }
  .delta-card small {
    font-size: 10px;
    color: #8c8c8c;
    line-height: 1.35;
  }

  .chart-canvas { min-width: 0; padding: 4px 8px 0; }
  .inspect-day {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 10px;
    padding: 10px 15px;
    font-size: 11px;
    color: #b4b4b4;
    border-top: 1px solid #141414;
  }
  .inspect-day select {
    max-width: 100%;
    border: 1px solid #2a2a2a;
    background: #0a0a0a;
    color: #f0f0f0;
    font: inherit;
    padding: 5px;
  }
  .inspect-day strong { color: #00cc66; }
  .inspect-meta { color: #888; margin-left: auto; }

  /* Collapsible CEX Panel */
  .cex-panel-toggle {
    width: 100%;
    border: 0;
    border-bottom: 1px solid #1a1a1a;
    background: transparent;
    color: inherit;
    text-align: left;
    cursor: pointer;
    transition: background-color 120ms ease;
  }
  .cex-panel-toggle:hover { background: #0d0d0d; }
  .cex-panel--collapsed .cex-panel-heading { border-bottom: 0; }
  .cex-heading-copy { display: flex; flex-direction: column; align-items: flex-start; }
  .cex-heading-title {
    display: block;
    margin: 4px 0;
    font-size: 15px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: .05em;
    color: #fff;
  }
  .cex-heading-desc { display: block; font-size: 11px; color: #9c9c9c; }
  .cex-header-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 10px;
  }
  .cex-collapsed-summary {
    color: #ff8a3d;
    font-size: 11px;
    font-weight: 500;
    padding: 3px 8px;
    border: 1px solid rgba(255, 138, 61, .35);
    background: rgba(255, 138, 61, .08);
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
  .cex-panel-toggle:hover .collapse-btn { border-color: #00cc66; color: #00cc66; }
  .row-count { color: #9c9c9c; font-size: 10px; }

  .cex-kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border-bottom: 1px solid #1a1a1a;
  }
  .cex-kpi {
    padding: 14px 15px;
    border-right: 1px solid #1a1a1a;
    background: #0a0a0a;
  }
  .cex-kpi:last-child { border-right: 0; }
  .cex-kpi strong {
    display: block;
    margin: 8px 0 4px;
    font-size: clamp(16px, 1.5vw, 22px);
    font-weight: 600;
    color: #fff;
  }
  .cex-kpi small { display: block; color: #9c9c9c; font-size: 11px; }
  .cex-kpi--primary {
    background: rgba(255, 138, 61, .07);
    box-shadow: inset 3px 0 0 #ff8a3d;
  }
  .cex-kpi--primary strong { color: #ff8a3d; }

  .tone-pos { color: #00cc66 !important; }
  .tone-neg { color: #ff6b78 !important; }

  .cex-chart-section { border-bottom: 1px solid #1a1a1a; }
  .cex-range-bar { padding: 8px 15px; border-bottom: 1px solid #141414; }
  .cex-sub-heading { border-bottom: 0; padding-bottom: 6px; }

  /* Exchange & Wallet Breakdown Table */
  .table-scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 11px; }
  th, td {
    padding: 10px 14px;
    text-align: right;
    border-bottom: 1px solid #141414;
    white-space: nowrap;
  }
  th { color: #9c9c9c; font-size: 10px; font-weight: 600; letter-spacing: .08em; background: #0a0a0a; }
  th:first-child, td:first-child { text-align: left; }
  .exchange-row { cursor: pointer; transition: background-color 120ms ease; }
  .exchange-row:hover { background: #0f0f0f; }
  .exchange-row--inactive { opacity: .62; }
  .num-primary { color: #fff; font-weight: 600; }

  .exchange-toggle {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    border: 0;
    background: transparent;
    color: #fff;
    padding: 0;
    cursor: pointer;
  }
  .ex-expand-icon { color: #00cc66; width: 10px; display: inline-block; }
  .ex-dot { width: 8px; height: 8px; display: inline-block; flex-shrink: 0; }
  .wallet-count { color: #9c9c9c; font-size: 10px; }

  .wallet-subrow { background: #060606; color: #c8c8c8; }
  .wallet-subrow:hover { background: #0b0b0b; }
  .wallet-subrow--zero { opacity: .55; }
  .wallet-cell {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding-left: 14px;
  }
  .wallet-branch { color: #444; }
  .wallet-label { color: #e8e8e8; }
  .role-badge, .source-badge {
    font-size: 9px;
    letter-spacing: .06em;
    padding: 1px 5px;
    border: 1px solid #262626;
    color: #b4b4b4;
    background: #0d0d0d;
  }
  .source-badge { border-color: rgba(0, 204, 102, .25); color: #9ce0bc; }
  .wallet-addr { color: #78b0ff; text-decoration: none; font-size: 11px; }
  .wallet-addr:hover { color: #00cc66; text-decoration: underline; }
  .wallet-note {
    padding: 4px 0 0 30px;
    font-size: 10px;
    color: #888;
    white-space: normal;
    max-width: 680px;
  }

  .method-panel { padding: 15px; font-size: 11px; line-height: 1.65; }
  .method-panel p { max-width: 1120px; margin: 8px 0 0; color: #b4b4b4; }
  .method-panel code {
    color: #00cc66;
    background: #111;
    border: 1px solid #1f1f1f;
    padding: 0 4px;
    font-size: 10px;
  }
  .method-panel .source-line { color: #777; margin-top: 12px; }

  @media (max-width: 1100px) {
    .metric-grid--lanes { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .range-delta-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .delta-card { border-bottom: 1px solid #141414; }
    .burn-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .burn-item { border-bottom: 1px solid #1a1a1a; }
    .cex-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .cex-kpi { border-bottom: 1px solid #1a1a1a; }
  }

  @media (max-width: 820px) {
    .supply-shell { padding: 18px 12px 56px; }
    .terminal-header, .panel-heading { align-items: flex-start; flex-direction: column; }
    .metric-grid--summary { grid-template-columns: 1fr; }
    .metric-grid--lanes { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .range-delta-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .legend { justify-content: flex-start; }
    .cex-header-actions { justify-content: flex-start; }
  }

  @media (max-width: 520px) {
    .metric-grid--summary, .burn-strip, .cex-kpi-grid { grid-template-columns: 1fr; }
    .metric { min-height: 0; padding: 11px; }
    .zoom-hint, .selected-day { display: none; }
  }
</style>
