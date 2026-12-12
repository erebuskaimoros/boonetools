<script>
  import CompactTableSort from './components/CompactTableSort.svelte';
  import { onDestroy, onMount } from 'svelte';
  import { subscribeLiveStream } from './api/chain-stream.js';
  import { formatLocalDateTime, localTimeZone } from './utils/datetime.js';
  import { createVisiblePoll } from './utils/visible-poll.js';
  import RangeSummary from './charts/RangeSummary.svelte';
  import TimeSeriesChart from './charts/TimeSeriesChart.svelte';
  import TerminalAlert from './components/terminal/TerminalAlert.svelte';
  import { fetchAffiliateSeries, fetchAffiliatesSummary } from './affiliates/api.js';
  import { buildAffiliateHistoryOption } from './affiliates/charts.js';
  import SwapDrilldown from './affiliates/SwapDrilldown.svelte';
  import { resolveAffiliateSwapWindow } from '../../shared/affiliates/swaps.js';
  import {
    AFFILIATES_CHART_RANGES,
    AFFILIATES_COLUMNS,
    AFFILIATES_LINE_OVERLAYS,
    AFFILIATES_TABLE_PERIODS,
    affiliateTableLayout,
    computeTcFeesSummary,
    filterAffiliateRows,
    formatAffBps,
    formatAffCount,
    formatAffPercent,
    formatAffRune,
    formatAffUsd,
    normalizeAffiliateSeries,
    normalizeAffiliatesSummary,
    selectAffiliatePeriodRows,
    sortAffiliateRows
  } from './affiliates/model.js';

  const REFRESH_MS = 5 * 60 * 1000;
  const MAX_SERIES_CACHE_ENTRIES = 64;
  const DEFAULT_VISIBLE_ROWS = 25;
  const JITTER_MIN_MS = 150;
  const JITTER_MAX_MS = 1_200;

  let payload = null;
  let loading = true;
  let refreshing = false;
  let summaryError = '';
  let summaryGeneration = 0;
  let summaryController;
  let refreshPoll;
  let streamSubscription;
  let streamState = 'connecting';
  let lastRevision = '';
  let pendingRefreshTimer = null;
  let pendingTargetRevision = '';
  let pendingForceRerun = false;

  // Section [01] matrix state
  let tablePeriodId = '30d';
  let viewMode = 'brand'; // 'brand' | 'code'
  let search = '';
  let matrixWidth = 1000;
  let sort = { column: 'volumeUsd', direction: 'desc' };
  let showAllRows = false;
  let excludeStoFromTcFees = false;
  let failedLogos = {};

  // Expanded row detail drawer state
  let selectedId = '';
  let selectedMode = 'brand';
  let selectedSeries = null;
  let seriesLoading = false;
  let seriesError = '';
  let rangeId = '30d';
  let lineMetricId = 'none';
  let detailHidden = [];
  let detailRolling = [];
  let detailZoomWindow = null;
  let detailGrain = 'day';
  let selectedBucket = null;
  let rollingHistory = null;
  let rollingLoading = false;
  let rollingError = '';
  let rollingKey = '';
  let seriesController;
  let seriesSequence = 0;
  let rollingController;
  let rollingSequence = 0;
  const seriesCache = new Map();

  $: dashboard = normalizeAffiliatesSummary(payload || {});
  $: liveOverlayActive = Boolean(dashboard.live?.active);
  $: liveThroughHeight = dashboard.live?.throughHeight ?? null;
  $: liveThroughTime = dashboard.live?.throughTime || dashboard.asOf;
  $: currentRevision = dashboard.modelRevision || dashboard.asOf || 'init';
  $: layout = affiliateTableLayout(matrixWidth, sort.column);
  $: tablePeriod = AFFILIATES_TABLE_PERIODS.find((p) => p.id === tablePeriodId) || AFFILIATES_TABLE_PERIODS[2];
  $: activeSummary = dashboard.periodSummaries?.[tablePeriodId] || {};
  $: tcFeesCard = computeTcFeesSummary(activeSummary, dashboard.brands, tablePeriodId, {
    excludeSto: excludeStoFromTcFees
  });
  $: sourceEntities = viewMode === 'code' ? dashboard.codes : dashboard.brands;
  $: periodRows = selectAffiliatePeriodRows(sourceEntities, tablePeriodId);
  $: filteredRows = sortAffiliateRows(filterAffiliateRows(periodRows, { search }), sort);
  $: visibleRows = (showAllRows || search.trim().length > 0)
    ? filteredRows
    : filteredRows.slice(0, DEFAULT_VISIBLE_ROWS);
  $: displayedPoints = selectedSeries && selectedSeries.affiliate === selectedId && selectedSeries.viewMode === selectedMode
    ? selectedSeries.points
    : [];
  $: rollingPoints = rollingHistory && rollingHistory.affiliate === selectedId && rollingHistory.viewMode === selectedMode
    ? rollingHistory.points
    : [];
  $: activeLineOverlay = AFFILIATES_LINE_OVERLAYS.find((o) => o.id === lineMetricId) || AFFILIATES_LINE_OVERLAYS[0];
  $: if (detailRolling.length && selectedSeries && selectedSeries.affiliate === selectedId && selectedSeries.viewMode === selectedMode) {
    loadRollingHistory(selectedId, selectedMode, selectedSeries);
  }

  function extractRevision(rawPayload) {
    return String(
      rawPayload?.model_revision
      || rawPayload?.live?.model_revision
      || rawPayload?.read_model?.model_revision
      || rawPayload?.as_of
      || ''
    );
  }

  function randomJitterMs(minMs = JITTER_MIN_MS, maxMs = JITTER_MAX_MS) {
    const span = Math.max(0, maxMs - minMs);
    return minMs + Math.floor(Math.random() * (span + 1));
  }

  function scheduleSilentRefresh(delayMs = randomJitterMs(), targetRevision = '') {
    pendingTargetRevision = targetRevision || '';
    if (typeof window === 'undefined') {
      void loadSummary(true, true);
      return;
    }
    if (pendingRefreshTimer) window.clearTimeout(pendingRefreshTimer);
    pendingRefreshTimer = window.setTimeout(() => {
      pendingRefreshTimer = null;
      const target = pendingTargetRevision;
      pendingTargetRevision = '';
      if (target && target === lastRevision) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void loadSummary(true, true);
    }, Math.max(0, Math.trunc(delayMs)));
  }

  function streamStateLabel(status) {
    if (status === 'live') return 'LIVE';
    if (status === 'connecting') return 'CONNECTING';
    if (status === 'reconnecting') return 'RECONNECTING';
    return 'OFFLINE';
  }

  function cacheKey(id, mode, range, revision = currentRevision) {
    return `${mode}|${id}|${range}|${revision || 'init'}`;
  }

  function setSeriesCache(id, mode, range, value, revision = currentRevision) {
    const prefix = `${mode}|${id}|${range}|`;
    for (const existing of seriesCache.keys()) {
      if (existing.startsWith(prefix)) seriesCache.delete(existing);
    }
    if (seriesCache.size >= MAX_SERIES_CACHE_ENTRIES) {
      const oldest = seriesCache.keys().next().value;
      if (oldest) seriesCache.delete(oldest);
    }
    seriesCache.set(cacheKey(id, mode, range, revision), value);
  }

  async function loadSummary(forceRefresh = false, silent = false) {
    if (refreshing && silent) {
      pendingForceRerun = true;
      return;
    }
    const generation = ++summaryGeneration;
    summaryController?.abort();
    summaryController = new AbortController();
    refreshing = true;
    if (!silent) {
      loading = !payload;
      summaryError = '';
    }
    try {
      const nextPayload = await fetchAffiliatesSummary({
        forceRefresh,
        signal: summaryController.signal
      });
      if (generation !== summaryGeneration) return;
      const prevRevision = extractRevision(payload);
      payload = nextPayload;
      const nextRevision = extractRevision(nextPayload);
      if (nextRevision) lastRevision = nextRevision;
      summaryError = '';
      if (selectedId && (forceRefresh || (nextRevision && nextRevision !== prevRevision))) {
        void loadSelectedSeries(selectedId, selectedMode, rangeId, true, {
          silent: true,
          revision: nextRevision || currentRevision
        });
        if (detailRolling.length && rangeId !== 'all') {
          void loadRollingHistory(selectedId, selectedMode, null, true);
        }
      }
    } catch (error) {
      if (error?.name !== 'AbortError' && generation === summaryGeneration) {
        summaryError = error?.message || 'Affiliates snapshot could not be loaded';
      }
    } finally {
      if (generation === summaryGeneration) {
        loading = false;
        refreshing = false;
        if (pendingForceRerun) {
          pendingForceRerun = false;
          scheduleSilentRefresh(randomJitterMs(JITTER_MIN_MS, JITTER_MAX_MS));
        }
      }
    }
  }

  async function loadSelectedSeries(id, mode, range, forceRefresh = false, options = {}) {
    const silent = Boolean(options.silent);
    const revision = options.revision ?? currentRevision;
    const key = cacheKey(id, mode, range, revision);
    const cached = !forceRefresh ? seriesCache.get(key) : null;
    if (cached) {
      selectedSeries = cached;
      seriesError = '';
      return;
    }
    const sequence = ++seriesSequence;
    seriesController?.abort();
    seriesController = new AbortController();
    if (!silent || selectedSeries?.affiliate !== id || selectedSeries?.viewMode !== mode) {
      seriesLoading = true;
    }
    if (!silent) seriesError = '';
    try {
      const raw = await fetchAffiliateSeries(id, {
        mode,
        range,
        forceRefresh,
        signal: seriesController.signal
      });
      const result = normalizeAffiliateSeries(raw);
      if (sequence !== seriesSequence || id !== selectedId || mode !== selectedMode || range !== rangeId) return;
      setSeriesCache(id, mode, range, result, revision);
      selectedSeries = result;
      seriesError = '';
    } catch (error) {
      if (error?.name !== 'AbortError' && sequence === seriesSequence) {
        seriesError = error?.message || 'Affiliate daily history could not be loaded';
      }
    } finally {
      if (sequence === seriesSequence) seriesLoading = false;
    }
  }

  function cancelRollingHistory() {
    rollingSequence += 1;
    rollingController?.abort();
    rollingLoading = false;
    rollingKey = '';
    rollingError = '';
  }

  async function loadRollingHistory(id, mode, currentSeries, forceRefresh = false) {
    const targetKey = `${mode}:${id}`;
    const cached = !forceRefresh && currentSeries?.range === 'all'
      ? currentSeries
      : !forceRefresh
        ? seriesCache.get(cacheKey(id, mode, 'all'))
        : null;
    if (cached) {
      cancelRollingHistory();
      rollingHistory = cached;
      return;
    }
    if (!forceRefresh && rollingLoading && rollingKey === targetKey) return;
    cancelRollingHistory();
    const sequence = rollingSequence;
    rollingKey = targetKey;
    rollingController = new AbortController();
    rollingLoading = true;
    try {
      const raw = await fetchAffiliateSeries(id, {
        mode,
        range: 'all',
        forceRefresh,
        signal: rollingController.signal
      });
      const result = normalizeAffiliateSeries(raw);
      if (sequence !== rollingSequence || id !== selectedId || mode !== selectedMode) return;
      setSeriesCache(id, mode, 'all', result);
      rollingHistory = result;
    } catch (error) {
      if (error?.name !== 'AbortError' && sequence === rollingSequence) {
        rollingError = error?.message || 'Rolling-average history could not be loaded';
      }
    } finally {
      if (sequence === rollingSequence) rollingLoading = false;
    }
  }

  async function toggleRow(row) {
    const id = row.id;
    const mode = viewMode;
    cancelRollingHistory();
    rollingHistory = null;
    if (selectedId === id && selectedMode === mode) {
      seriesController?.abort();
      selectedId = '';
      selectedSeries = null;
      seriesError = '';
      detailZoomWindow = null;
      detailGrain = 'day';
      selectedBucket = null;
      return;
    }
    selectedId = id;
    selectedMode = mode;
    selectedSeries = null;
    seriesError = '';
    detailZoomWindow = null;
    detailGrain = 'day';
    selectedBucket = null;
    await loadSelectedSeries(id, mode, rangeId);
  }

  function selectBucket(clickedDay, grain = detailGrain) {
    if (!clickedDay || !selectedId) return;
    try {
      const win = resolveAffiliateSwapWindow(grain, clickedDay);
      selectedBucket = {
        period: win.period,
        start: win.start,
        endDay: win.endDay
      };
    } catch {
      // Ignore out-of-range clicks.
    }
  }

  async function selectRange(nextRange) {
    if (!selectedId || (nextRange === rangeId && !seriesError)) return;
    rangeId = nextRange;
    detailZoomWindow = null;
    await loadSelectedSeries(selectedId, selectedMode, nextRange);
  }

  function setViewMode(nextMode) {
    if (nextMode === viewMode) return;
    viewMode = nextMode;
    selectedId = '';
    selectedSeries = null;
    seriesError = '';
    detailZoomWindow = null;
    detailGrain = 'day';
    selectedBucket = null;
    cancelRollingHistory();
    rollingHistory = null;
    showAllRows = false;
  }

  function selectSort(columnId) {
    const column = AFFILIATES_COLUMNS.find((candidate) => candidate.id === columnId);
    if (!column) return;
    sort = sort.column === columnId
      ? { column: columnId, direction: sort.direction === 'asc' ? 'desc' : 'asc' }
      : { column: columnId, direction: column.defaultDirection };
  }

  function sortAria(columnId) {
    if (sort.column !== columnId) return 'none';
    return sort.direction === 'asc' ? 'ascending' : 'descending';
  }

  function sortIndicator(columnId) {
    if (sort.column !== columnId) return '↕';
    return sort.direction === 'asc' ? '↑' : '↓';
  }

  function detailId(id) {
    return `affiliate-detail-${String(id).replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
  }

  function rowAnchorId(id) {
    return `affiliate-row-${String(id).replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
  }

  function handleLogoError(id) {
    failedLogos = { ...failedLogos, [id]: true };
  }

  function monogram(name) {
    const clean = String(name || '?').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    return clean.slice(0, 2) || '??';
  }

  function displayTimestamp(value) {
    return value ? formatLocalDateTime(value) : '—';
  }

  function displayDay(value) {
    if (!value) return '—';
    const parsed = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(parsed.getTime())
      ? parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
      : '—';
  }

  function metricValue(row, id) {
    if (id === 'swaps') return formatAffCount(row.swaps);
    if (id === 'tcFeePercent' || id === 'affiliateFeePercent') return formatAffPercent(row[id], 2);
    return formatAffUsd(row[id], { compact: true });
  }

  function metricTitle(row, id) {
    switch (id) {
      case 'swaps': return undefined;
      case 'tcFeePercent': return formatAffBps(row.tcFeeBps);
      case 'affiliateFeePercent': return formatAffBps(row.affiliateFeeBps);
      case 'tcFeesUsd': return `${formatAffUsd(row.tcFeesUsd)} (${formatAffRune(row.tcFeesRune)})`;
      case 'affiliateFeesUsd': return `${formatAffUsd(row.affiliateFeesUsd)} (${formatAffRune(row.affiliateFeesRune)})`;
      default: return formatAffUsd(row[id]);
    }
  }

  function formatCodesLine(row) {
    if (viewMode === 'code') {
      return row.brandName && row.brandName !== row.name ? row.brandName : 'AFFILIATE CODE';
    }
    if (!row.codes?.length) return row.id;
    const shown = row.codes.slice(0, 4).join(' · ');
    return row.codes.length > 4 ? `${shown} +${row.codes.length - 4}` : shown;
  }

  function handleKeydown(event) {
    const tag = event.target?.tagName?.toLowerCase();
    const inInput = tag === 'input' || tag === 'textarea' || event.target?.isContentEditable;
    if (event.key === 'Escape' && selectedId && !inInput) {
      seriesController?.abort();
      selectedId = '';
      selectedSeries = null;
      detailZoomWindow = null;
      return;
    }
    if (inInput || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'r' || event.key === 'R') {
      event.preventDefault();
      void loadSummary(true, false);
    }
  }

  onMount(() => {
    // Subscribe before initial HTTP fetch so model_ready hints arriving during
    // initial load are never missed.
    streamSubscription = subscribeLiveStream({
      models: ['affiliates:v1'],
      onStateChange(state) {
        streamState = state?.status || 'closed';
      },
      onModelReady(event) {
        if (event?.revision && event.revision === lastRevision) return;
        scheduleSilentRefresh(randomJitterMs(JITTER_MIN_MS, JITTER_MAX_MS), event?.revision || '');
      },
      onReset(event) {
        const maxJitter = Math.max(
          JITTER_MAX_MS,
          Math.min(3_500, Number(event?.resync_jitter_ms) || JITTER_MAX_MS)
        );
        scheduleSilentRefresh(randomJitterMs(JITTER_MIN_MS, maxJitter), '');
      }
    });
    streamState = streamSubscription?.getState?.()?.status || streamState;

    void loadSummary(false, false);
    refreshPoll = createVisiblePoll(() => loadSummary(true, true), {
      intervalMs: REFRESH_MS,
      immediate: false
    });
  });

  onDestroy(() => {
    streamSubscription?.close();
    refreshPoll?.stop();
    if (pendingRefreshTimer && typeof window !== 'undefined') window.clearTimeout(pendingRefreshTimer);
    summaryController?.abort();
    seriesController?.abort();
    cancelRollingHistory();
  });
</script>

<svelte:window on:keydown={handleKeydown} />

<svelte:head>
  <title>THORChain Affiliates | BooneTools</title>
  <meta name="description" content="Track THORChain affiliate swap volume, TC liquidity fees generated, affiliate fee revenue, market share, and daily history." />
</svelte:head>

<main class="affiliates-page">
  <header class="terminal-header">
    <div>
      <span class="eyebrow">THORCHAIN · AFFILIATE ECONOMICS</span>
      <h1>AFFILIATES<span class="title-cursor">_</span></h1>
      <p>Affiliate swap volume, THORChain liquidity fees generated, and affiliate revenue across frontends and wallets. Click any row for daily history.</p>
    </div>
    <div class="header-telemetry">
      <div class="status-pills">
        <span
          class="status-pill stream-pill"
          class:live={streamState === 'live'}
          class:warn={streamState === 'connecting' || streamState === 'reconnecting'}
          title="Live event stream health (independent of model freshness)"
        >
          <span class="status-dot"></span>
          <span>STREAM · {streamStateLabel(streamState)}</span>
        </span>
        <span
          class="status-pill"
          class:live={!dashboard.stale && liveOverlayActive}
          class:refreshing
          class:stale={dashboard.stale}
          title="Authoritative server read-model state"
        >
          <span class="status-dot"></span>
          <span>{refreshing ? 'RECONCILING' : dashboard.stale ? 'STALE MODEL' : liveOverlayActive ? 'LIVE OVERLAY' : '15M SNAPSHOT'}</span>
        </span>
        <button
          class="refresh-btn"
          disabled={refreshing}
          on:click={() => loadSummary(true, false)}
          title="Refresh affiliate metrics (shortcut: R)"
        >[R] REFRESH</button>
      </div>
      <div class="freshness-meta">
        <span>THROUGH · {displayTimestamp(liveThroughTime)}{liveThroughHeight ? ` · BLK ${formatAffCount(liveThroughHeight)}` : ''}</span>
        {#if dashboard.latestDay}
          <span>LATEST UTC DAY · {dashboard.latestDay}</span>
        {/if}
      </div>
    </div>
  </header>

  {#if summaryError}
    <TerminalAlert tone="err" tag="ERR">
      {summaryError} <button class="inline-action" on:click={() => loadSummary(true, false)}>retry</button>
    </TerminalAlert>
  {/if}
  {#if dashboard.stale}
    <TerminalAlert tone="warn" tag="STALE">Serving the last cached Affiliates snapshot while Midgard refreshes.</TerminalAlert>
  {/if}
  {#each dashboard.warnings as warning}
    <TerminalAlert tone="warn" tag="DATA">{warning}</TerminalAlert>
  {/each}

  <section class="kpi-grid" aria-label={`Affiliate summary for ${tablePeriod.label}`}>
    <article class="kpi-card">
      <span class="kpi-label"><span class="kpi-idx">01</span> AFFILIATED VOLUME · {tablePeriod.label}</span>
      <strong class="kpi-value" title={formatAffUsd(activeSummary.affiliatedVolumeUsd)}>
        {loading && !payload ? '…' : formatAffUsd(activeSummary.affiliatedVolumeUsd, { compact: true })}
      </strong>
      <small class="kpi-sub">
        {#if activeSummary.affiliatedVolumeSharePercent !== null && activeSummary.affiliatedVolumeSharePercent !== undefined}
          {formatAffPercent(activeSummary.affiliatedVolumeSharePercent, 1)} OF TOTAL TC VOLUME
        {:else}
          TOTAL TC · {formatAffUsd(activeSummary.totalNetworkVolumeUsd, { compact: true })}
        {/if}
      </small>
    </article>

    <article class="kpi-card">
      <span class="kpi-label"><span class="kpi-idx">02</span> TC FEES GENERATED · {tablePeriod.label}</span>
      <div class="kpi-value-row">
        <strong class="kpi-value amber" title={formatAffUsd(tcFeesCard.tcFeesUsd)}>
          {loading && !payload ? '…' : formatAffUsd(tcFeesCard.tcFeesUsd, { compact: true })}
        </strong>
        <button
          type="button"
          class="kpi-toggle"
          class:active={excludeStoFromTcFees}
          aria-pressed={excludeStoFromTcFees}
          on:click={() => excludeStoFromTcFees = !excludeStoFromTcFees}
          title="Exclude swap.THORChain.org (sto) from TC fees generated total"
        >{excludeStoFromTcFees ? '[✓ EXCL. STO]' : '[EXCL. STO]'}</button>
      </div>
      <small class="kpi-sub">
        AVG {formatAffPercent(tcFeesCard.avgTcFeePercent, 2)} ({formatAffBps(tcFeesCard.avgTcFeeBps)}) · {formatAffRune(tcFeesCard.tcFeesRune)}
      </small>
    </article>

    <article class="kpi-card">
      <span class="kpi-label"><span class="kpi-idx">03</span> AFFILIATE FEES EARNED · {tablePeriod.label}</span>
      <strong class="kpi-value accent" title={formatAffUsd(activeSummary.affiliatedFeesUsd)}>
        {loading && !payload ? '…' : formatAffUsd(activeSummary.affiliatedFeesUsd, { compact: true })}
      </strong>
      <small class="kpi-sub">
        AVG {formatAffPercent(activeSummary.avgAffiliateFeePercent, 2)} ({formatAffBps(activeSummary.avgAffiliateFeeBps)}) · {formatAffRune(activeSummary.affiliatedFeesRune)}
      </small>
    </article>

    <article class="kpi-card">
      <span class="kpi-label"><span class="kpi-idx">04</span> AFFILIATED SWAPS · {tablePeriod.label}</span>
      <strong class="kpi-value">
        {loading && !payload ? '…' : formatAffCount(activeSummary.affiliatedSwaps)}
      </strong>
      <small class="kpi-sub">
        AVG SWAP {formatAffUsd(activeSummary.avgSwapUsd, { compact: true })} · {activeSummary.activeBrandCount || 0} BRANDS / {activeSummary.activeCodeCount || 0} CODES
      </small>
    </article>
  </section>

  <!-- SECTION [01]: AFFILIATE PERFORMANCE MATRIX -->
  <section class="panel" bind:clientWidth={matrixWidth} aria-labelledby="affiliate-matrix-title">
    <div class="panel-heading">
      <div>
        <span class="section-index">[01]</span>
        <h2 id="affiliate-matrix-title">AFFILIATE PERFORMANCE MATRIX</h2>
        <p>
          Trailing {tablePeriod.label} UTC days ({activeSummary.startDay || '—'} → {activeSummary.endDay || '—'}).
          Click any affiliate row to inspect daily Volume, TC Liquidity Fees, and Affiliate Fees.
        </p>
      </div>
      <div class="table-controls">
        <div class="control-group">
          <span>WINDOW</span>
          <div class="btn-group" role="group" aria-label="Leaderboard window">
            {#each AFFILIATES_TABLE_PERIODS as period}
              <button
                class:active={tablePeriodId === period.id}
                aria-pressed={tablePeriodId === period.id}
                on:click={() => tablePeriodId = period.id}
              >[{period.label}]</button>
            {/each}
          </div>
        </div>
        <div class="control-group">
          <span>VIEW</span>
          <div class="btn-group" role="group" aria-label="Grouping view">
            <button
              class:active={viewMode === 'brand'}
              aria-pressed={viewMode === 'brand'}
              on:click={() => setViewMode('brand')}
            >[GROUPED]</button>
            <button
              class:active={viewMode === 'code'}
              aria-pressed={viewMode === 'code'}
              on:click={() => setViewMode('code')}
            >[BY CODE]</button>
          </div>
        </div>
        <label class="search-control">
          <span>FILTER</span>
          <input bind:value={search} type="search" placeholder="THORWALLET / T1" aria-label="Filter affiliates" />
        </label>
        <CompactTableSort columns={AFFILIATES_COLUMNS} {sort} {selectSort} />
      </div>
    </div>

    {#if loading && !payload}
      <div class="loading-state" aria-live="polite">▓░░░░ SYNCING AFFILIATE HISTORY FROM MIDGARD<span>_</span></div>
    {:else}
      <div class="table-scroll">
        <table>
          {#if !layout.details.length}
            <colgroup>
              <col style="width:240px" />
              <col style="width:110px" />
              <col style="width:92px" />
              <col style="width:108px" />
              <col style="width:110px" />
              <col style="width:102px" />
              <col style="width:110px" />
              <col style="width:104px" />
            </colgroup>
          {/if}
          <thead>
            <tr class="group-row">
              <th colspan="1">AFFILIATE</th>
              <th colspan="3">VOLUME &amp; ACTIVITY · {tablePeriod.label}</th>
              <th colspan="2">TC LIQUIDITY FEES</th>
              <th colspan="2">AFFILIATE REVENUE</th>
            </tr>
            <tr class="column-row">
              {#each layout.visible as column (column.id)}
                <th aria-sort={sortAria(column.id)}>
                  <button
                    class="sort-button"
                    class:active={sort.column === column.id}
                    title={column.description || column.label}
                    on:click={() => selectSort(column.id)}
                  >
                    <span>{column.label}</span><i>{sortIndicator(column.id)}</i>
                  </button>
                </th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each visibleRows as row, index (`${viewMode}:${row.id}`)}
              {@const isExpanded = selectedId === row.id && selectedMode === viewMode}
              <tr
                id={rowAnchorId(row.id)}
                class="affiliate-row"
                class:expanded={isExpanded}
                on:click={() => toggleRow(row)}
              >
                <td class="affiliate-cell">
                  <button
                    class="affiliate-toggle"
                    aria-expanded={isExpanded}
                    aria-controls={detailId(row.id)}
                    on:click|stopPropagation={() => toggleRow(row)}
                  >
                    <span class="row-number">{String(index + 1).padStart(2, '0')}</span>
                    <span class="chevron">{isExpanded ? '▾' : '▸'}</span>
                    {#if row.logo && !failedLogos[row.id]}
                      <img src={row.logo} alt="" on:error={() => handleLogoError(row.id)} />
                    {:else}
                      <span class="logo-fallback" style={`border-color:${row.color};color:${row.color}`}>{monogram(row.name)}</span>
                    {/if}
                    <span class="affiliate-name">
                      {#if viewMode === 'code' && layout.details.length}
                        <strong>{row.code}</strong>
                        <small>{row.brandName && row.brandName !== row.code ? row.brandName : 'AFFILIATE CODE'}</small>
                      {:else}
                        <strong>{#each row.name.split('.') as part, i}{#if i}.<wbr />{/if}{part}{/each}</strong>
                        <small>{formatCodesLine(row)}</small>
                      {/if}
                    </span>
                  </button>
                </td>
                {#each layout.visible.slice(1) as column (column.id)}
                  <td class="number" data-metric={column.id} title={metricTitle(row, column.id)}>
                    {metricValue(row, column.id)}
                  </td>
                {/each}
              </tr>

              {#if isExpanded}
                <tr class="detail-row">
                  <td colspan={layout.visible.length}>
                    <section id={detailId(row.id)} class="detail-panel" aria-label={`${row.name} daily volume, TC fees, and affiliate fees`}>
                      {#if layout.details.length}
                        <dl class="affiliate-metrics">
                          {#each layout.details as column (column.id)}
                            <div>
                              <dt>{column.label}</dt>
                              <dd class="number" data-metric={column.id} title={metricTitle(row, column.id)}>
                                {metricValue(row, column.id)}
                              </dd>
                            </div>
                          {/each}
                        </dl>
                      {/if}
                      <div class="detail-heading">
                        <div>
                          <span class="detail-kicker">
                            {row.name.toUpperCase()} · {viewMode === 'code' ? `CODE ${row.code}` : `${row.codes.length} ${row.codes.length === 1 ? 'CODE' : 'CODES'}: ${row.codes.join(', ')}`}
                          </span>
                          <h3>VOLUME + TC LIQUIDITY FEES + AFFILIATE FEES</h3>
                        </div>
                        <div class="range-copy">
                          <span>{displayDay(detailZoomWindow?.startDay || displayedPoints[0]?.day)} → {displayDay(detailZoomWindow?.endDay || displayedPoints.at(-1)?.day)}</span>
                          {#if detailZoomWindow}<b>CUSTOM ZOOM</b>{/if}
                        </div>
                      </div>

                      <RangeSummary
                        rows={displayedPoints}
                        window={detailZoomWindow}
                        loading={seriesLoading && !displayedPoints.length}
                        metrics={[
                          { field: 'volumeUsd', label: 'Volume', kind: 'flow', unit: 'usd' },
                          { field: 'tcFeesUsd', label: 'TC Fees', kind: 'flow', unit: 'usd' },
                          { field: 'affiliateFeesUsd', label: 'Affiliate Fees', kind: 'flow', unit: 'usd' },
                          { field: 'swaps', label: 'Swaps', kind: 'flow', unit: '' }
                        ]}
                      />

                      <div class="chart-controls" aria-label="Affiliate chart controls">
                        <div class="range-buttons" role="group" aria-label="History range">
                          {#each AFFILIATES_CHART_RANGES as range}
                            <button
                              class:active={!detailZoomWindow && rangeId === range.id}
                              aria-pressed={!detailZoomWindow && rangeId === range.id}
                              on:click={() => selectRange(range.id)}
                            >[{range.label}]</button>
                          {/each}
                        </div>
                        <div class="overlay-picker">
                          <span>OVERLAY</span>
                          <div class="range-buttons" role="group" aria-label="Cumulative line overlay">
                            {#each AFFILIATES_LINE_OVERLAYS as overlay}
                              <button
                                class:active={lineMetricId === overlay.id}
                                aria-pressed={lineMetricId === overlay.id}
                                on:click={() => lineMetricId = overlay.id}
                              >[{overlay.label}]</button>
                            {/each}
                          </div>
                        </div>
                        <div class="zoom-buttons">
                          <button class="reset" disabled={!detailZoomWindow} on:click={() => detailZoomWindow = null}>[RESET ZOOM]</button>
                        </div>
                        <span class="zoom-hint">CLICK BAR FOR TOP SWAPS · DRAG TO ZOOM · DOUBLE-CLICK TO RESET</span>
                      </div>

                      {#if seriesError}
                        <div class="chart-state error">
                          ERR · {seriesError}
                          <button on:click={() => loadSelectedSeries(row.id, viewMode, rangeId, true)}>[R] RETRY</button>
                        </div>
                      {/if}
                      {#if seriesLoading && displayedPoints.length}
                        <div class="history-sync">SYNCING {row.name.toUpperCase()} HISTORY…</div>
                      {/if}
                      {#if detailRolling.length}
                        <div class="rolling-note" role="status">
                          {#if rollingLoading}LOADING EARLIER HISTORY FOR ROLLING AVERAGES…
                          {:else if rollingError}
                            WRN · {rollingError} · Averages use available history only.
                            <button class="inline-action" on:click={() => loadRollingHistory(row.id, viewMode, selectedSeries, true)}>[R] RETRY</button>
                          {:else}ROLLING AVGS · 7D SOLID / 30D DASHED / 90D DOTTED · FULL UTC WINDOWS{/if}
                        </div>
                      {/if}

                      <div class="chart-frame">
                        <TimeSeriesChart
                          points={displayedPoints}
                          options={{ lineMetric: lineMetricId, hidden: detailHidden, selectWithZoom: true }}
                          historyPoints={rollingPoints}
                          buildOption={buildAffiliateHistoryOption}
                          zoomWindow={detailZoomWindow}
                          onZoom={(win) => detailZoomWindow = win}
                          onSelect={(clickedDay) => selectBucket(clickedDay, detailGrain)}
                          onGrainChange={(nextGrain) => {
                            detailGrain = nextGrain;
                            selectedBucket = null;
                          }}
                          onRollingChange={(ids) => detailRolling = ids}
                          onHiddenChange={(ids) => detailHidden = ids}
                          loading={seriesLoading}
                          hasData={displayedPoints.length > 0}
                          height="430px"
                          narrowHeight="360px"
                          loadingText={`LOADING ${row.name.toUpperCase()} DAILY HISTORY`}
                          emptyText="NO DAILY HISTORY AVAILABLE FOR THIS AFFILIATE"
                          ariaLabel={`${row.name} daily swap volume, THORChain liquidity fees, and affiliate fees in US dollars. Click any bar to inspect the top 10 swaps by TC fee.`}
                        />
                      </div>

                      {#if selectedBucket}
                        {#key `${row.id}:${viewMode}:${selectedBucket.period}:${selectedBucket.start}`}
                          <SwapDrilldown
                            affiliateId={row.id}
                            affiliateName={row.name}
                            mode={viewMode}
                            period={selectedBucket.period}
                            start={selectedBucket.start}
                            endDay={selectedBucket.endDay}
                            refreshKey={currentRevision}
                            onClose={() => selectedBucket = null}
                          />
                        {/key}
                      {/if}

                      {#if selectedSeries && selectedSeries.affiliate === row.id}
                        {#each selectedSeries.warnings as warning}
                          <div class="coverage-warning-line">WRN · {warning}</div>
                        {/each}
                        <footer class="detail-foot">
                          <span class="foot-blue">BLUE · VOLUME</span>
                          <span class="foot-amber">AMBER · TC LIQUIDITY FEES</span>
                          <span class="foot-green">GREEN · AFFILIATE FEES</span>
                          {#if activeLineOverlay.field}
                            <span class="foot-white">WHITE · {activeLineOverlay.label}</span>
                          {/if}
                          <span>FIRST INDEXED · {selectedSeries.coverage?.first_indexed_day || '—'}</span>
                          <span>TC FEES VALUED AT HISTORICAL DAILY RUNE PRICE</span>
                        </footer>
                      {/if}
                    </section>
                  </td>
                </tr>
              {/if}
            {:else}
              <tr><td class="empty-row" colspan={layout.visible.length}>NO AFFILIATES MATCH CURRENT FILTER</td></tr>
            {/each}
          </tbody>
        </table>
      </div>

      <footer class="table-foot">
        <span>SHOWING {visibleRows.length} / {filteredRows.length} {viewMode === 'code' ? 'CODES' : 'BRANDS'}</span>
        {#if !search.trim() && filteredRows.length > DEFAULT_VISIBLE_ROWS}
          <button class="foot-toggle" on:click={() => showAllRows = !showAllRows}>
            {showAllRows ? `[SHOW TOP ${DEFAULT_VISIBLE_ROWS}]` : `[SHOW ALL ${filteredRows.length}]`}
          </button>
        {/if}
        <span>WINDOW · {tablePeriod.label} ({activeSummary.startDay || '—'} → {activeSummary.endDay || '—'})</span>
        <span>CLICK ANY ROW FOR DAILY CHART</span>
      </footer>
    {/if}
  </section>

  <footer class="method-line">
    <span>METHOD</span>
    <span>SOURCE · MIDGARD HISTORICAL + LIVE THORCHAIN WS BLOCK OVERLAY</span>
    <span>COMPOSITE ROUTES (E.G. SWAPKIT + WALLET) DEDUPLICATED IN NETWORK TOTALS</span>
    <span>PER-ROW VOLUME &amp; TC FEES CREDIT EACH PARTICIPATING AFFILIATE; AFF FEES CREDIT OWN EARNINGS ONLY</span>
    <span>TC FEES VALUED AT HISTORICAL UTC DAILY RUNE PRICE</span>
    <span>TIMES · {localTimeZone()} · DAILY BUCKETS UTC</span>
  </footer>
</main>

<style>
  :global(body) { background: var(--term-bg, #080808); }
  .affiliates-page { width: min(1600px, calc(100% - 40px)); margin: 0 auto; padding: 24px 0 56px; color: var(--term-text-body, #c8c8c8); }
  .terminal-header, .panel-heading, .table-controls, .control-group, .btn-group, .detail-heading, .chart-controls, .range-buttons, .overlay-picker, .zoom-buttons, .table-foot, .detail-foot, .method-line { display: flex; align-items: center; }

  .terminal-header { justify-content: space-between; gap: 24px; padding: 18px 0 22px; border-bottom: 1px solid var(--term-border, #1a1a1a); }
  .eyebrow, h1, h2, h3, button, input, th, td, .header-telemetry, .status-pill, .freshness-meta, .section-index, .detail-kicker, .range-copy, .table-foot, .detail-foot, .method-line, .kpi-label, .kpi-value, .kpi-sub { font-family: var(--term-font-mono, 'JetBrains Mono', monospace); }
  .eyebrow { color: var(--term-accent, #00cc66); font-size: 11px; font-weight: 700; letter-spacing: .12em; }
  h1 { margin: 7px 0 0; color: var(--term-text, #e8e8e8); font-size: clamp(24px, 3vw, 32px); letter-spacing: .07em; }
  .title-cursor { color: var(--term-accent, #00cc66); animation: blink 1.1s steps(1) infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  .terminal-header p { margin: 9px 0 0; color: var(--term-text-3, #666); font-size: 13px; max-width: 78ch; }
  .header-telemetry { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; font-variant-numeric: tabular-nums; }
  .status-pills { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; align-items: center; }
  .status-pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border: 1px solid var(--term-border, #1a1a1a); background: var(--term-surface, #0a0a0a); color: var(--term-text-2, #888); font-size: 10px; font-weight: 700; letter-spacing: .1em; white-space: nowrap; }
  .status-pill.live { border-color: var(--term-accent-edge, rgba(0, 204, 102, 0.4)); color: var(--term-accent, #00cc66); }
  .status-pill.warn, .status-pill.stale { border-color: rgba(212, 160, 23, 0.4); color: var(--term-amber, #d4a017); }
  .status-dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; }
  .status-pill.live .status-dot { box-shadow: 0 0 6px rgba(0, 204, 102, 0.4); }
  .status-pill.refreshing .status-dot { animation: pulse .9s steps(2) infinite; }
  @keyframes pulse { 50% { opacity: .25; } }
  .refresh-btn { min-height: 28px; padding: 4px 9px; border: 1px solid var(--term-border, #1a1a1a); background: var(--term-surface, #0a0a0a); color: var(--term-text-2, #888); font-size: 10px; font-weight: 600; letter-spacing: .08em; cursor: pointer; }
  .refresh-btn:hover:not(:disabled) { border-color: var(--term-accent, #00cc66); color: var(--term-accent, #00cc66); }
  .freshness-meta { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px 14px; color: var(--term-text-4, #666); font-size: 11px; letter-spacing: .04em; }
  .inline-action { padding: 0; border: 0; background: none; color: inherit; text-decoration: underline; cursor: pointer; }

  /* KPI Grid */
  .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); margin-top: 16px; border-top: 1px solid var(--term-border, #1a1a1a); border-left: 1px solid var(--term-border, #1a1a1a); }
  .kpi-card { min-width: 0; padding: 14px 16px; border-right: 1px solid var(--term-border, #1a1a1a); border-bottom: 1px solid var(--term-border, #1a1a1a); background: var(--term-surface, #0a0a0a); display: flex; flex-direction: column; gap: 6px; }
  .kpi-value-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .kpi-label { color: var(--term-text-4, #666); font-size: 10px; font-weight: 700; letter-spacing: .1em; }
  .kpi-toggle { padding: 3px 7px; border: 1px solid var(--term-border, #1a1a1a); background: var(--term-surface-deep, #050505); color: var(--term-text-3, #777); font-size: 10px; font-weight: 600; letter-spacing: .06em; line-height: 1.3; cursor: pointer; white-space: nowrap; }
  .kpi-toggle:hover { border-color: rgba(242, 190, 54, 0.5); color: var(--term-amber, #f2be36); }
  .kpi-toggle.active { border-color: rgba(242, 190, 54, 0.65); background: rgba(242, 190, 54, 0.1); color: var(--term-amber, #f2be36); }
  .kpi-idx { color: var(--term-accent, #00cc66); margin-right: 4px; }
  .kpi-value { color: var(--term-text, #e8e8e8); font-size: clamp(20px, 2vw, 26px); font-weight: 700; letter-spacing: -.01em; font-variant-numeric: tabular-nums; }
  .kpi-value.amber { color: var(--term-amber, #f2be36); }
  .kpi-value.accent { color: var(--term-accent, #00cc66); }
  .kpi-sub { color: var(--term-text-3, #777); font-size: 11px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }

  /* Panels */
  .panel { container-type: inline-size; margin-top: 18px; border: 1px solid var(--term-border, #1a1a1a); background: var(--term-surface, #0a0a0a); }
  .panel-heading { justify-content: space-between; gap: 20px; min-height: 66px; padding: 14px 16px 14px 18px; border-bottom: 1px solid var(--term-border, #1a1a1a); }
  .section-index { margin-right: 8px; color: var(--term-accent, #00cc66); font-size: 11px; font-weight: 700; }
  h2 { display: inline; margin: 0; color: var(--term-text, #e8e8e8); font-size: 12px; letter-spacing: .1em; }
  .panel-heading p { margin: 7px 0 0; color: var(--term-text-4, #666); font-size: 11px; }
  .table-controls { flex-wrap: wrap; justify-content: flex-end; gap: 8px 14px; }
  .control-group, .search-control, .overlay-picker { gap: 7px; color: var(--term-text-4, #666); font: 11px var(--term-font-mono, 'JetBrains Mono', monospace); letter-spacing: .08em; }
  .search-control { display: flex; align-items: center; }
  .search-control input { width: 168px; min-height: 32px; padding: 6px 9px; border: 1px solid var(--term-border, #1a1a1a); border-radius: 0; outline: none; background: var(--term-surface-deep, #050505); color: var(--term-text, #e8e8e8); font-size: 11px; text-transform: uppercase; }
  .search-control input::placeholder { color: var(--term-text-5, #444); }
  .search-control input:focus { border-color: rgba(0, 204, 102, .5); }
  .btn-group, .range-buttons, .zoom-buttons { gap: 3px; }
  .btn-group button, .range-buttons button, .zoom-buttons button, .foot-toggle { min-height: 32px; padding: 5px 8px; border: 1px solid transparent; background: transparent; color: var(--term-text-4, #666); font-size: 11px; cursor: pointer; white-space: nowrap; }
  .btn-group button:hover, .btn-group button.active, .range-buttons button:hover, .range-buttons button.active, .zoom-buttons button:hover:not(:disabled), .foot-toggle:hover { border-color: var(--term-border, #1a1a1a); color: var(--term-accent, #00cc66); }
  button:focus-visible, input:focus-visible { outline: 1px solid var(--term-accent, #00cc66); outline-offset: 2px; }
  button:disabled { opacity: .35; cursor: default; }
  .loading-state, .chart-state { min-height: 180px; display: grid; place-items: center; color: var(--term-info, #5588cc); font: 11px var(--term-font-mono, 'JetBrains Mono', monospace); letter-spacing: .08em; }
  .loading-state span { animation: pulse .9s steps(2) infinite; }

  /* Matrix Table */
  .table-scroll { max-width: 100%; overflow-x: auto; scrollbar-color: var(--term-border-strong, #252525) var(--term-surface-deep, #050505); }
  table { width: 100%; min-width: 940px; table-layout: fixed; border-collapse: collapse; }
  th { position: sticky; z-index: 3; padding: 0; border-right: 1px solid var(--term-border-faint, #111); border-bottom: 1px solid var(--term-border, #1a1a1a); background: var(--term-surface, #0a0a0a); color: var(--term-text-4, #666); font-size: 11px; white-space: nowrap; }
  .group-row th { top: 0; height: 27px; padding: 6px 12px; color: var(--term-text-5, #555); font-size: 10px; letter-spacing: .14em; text-align: center; }
  .column-row th { top: 27px; height: 38px; text-align: right; }
  .group-row th:first-child, .column-row th:first-child { position: sticky; left: 0; z-index: 5; width: 240px; text-align: left; }
  .sort-button { display: flex; align-items: center; justify-content: flex-end; gap: 6px; width: 100%; min-height: 38px; box-sizing: border-box; padding: 8px 11px; overflow: hidden; border: 0; background: none; color: inherit; font-size: inherit; letter-spacing: .06em; white-space: nowrap; cursor: pointer; }
  .sort-button span { overflow: hidden; text-overflow: ellipsis; }
  .column-row th:first-child .sort-button { justify-content: flex-start; padding-left: 14px; }
  .sort-button:hover, .sort-button.active { color: var(--term-accent, #00cc66); }
  .sort-button i { min-width: 8px; color: var(--term-text-6, #333); font-style: normal; }
  .sort-button.active i { color: inherit; }

  td { height: 52px; padding: 8px 11px; border-right: 1px solid var(--term-border-faint, #111); border-bottom: 1px solid var(--term-border-faint, #111); color: var(--term-text-2, #999); font-size: 12px; text-align: right; white-space: nowrap; }
  .affiliate-row { cursor: pointer; }
  .affiliate-row:hover, .affiliate-row.expanded { background: var(--term-surface-hover, #0d0d0d); }
  .affiliate-row.expanded td:first-child { box-shadow: inset 2px 0 0 var(--term-accent, #00cc66); }
  .affiliate-cell { position: sticky; left: 0; z-index: 2; width: 240px; padding: 0; background: inherit; text-align: left; }
  .affiliate-toggle { display: grid; grid-template-columns: 2.2ch 14px 24px minmax(0, 1fr); align-items: center; gap: 8px; width: 100%; min-height: 51px; padding: 7px 11px; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
  .row-number { color: var(--term-text-4, #666); font-size: 11px; font-variant-numeric: tabular-nums; text-align: right; }
  .chevron { color: var(--term-accent, #00cc66); font-size: 12px; }
  .affiliate-toggle img { width: 22px; height: 22px; object-fit: contain; }
  .logo-fallback { width: 22px; height: 22px; display: grid; place-items: center; border: 1px solid var(--term-border, #252525); background: var(--term-surface-deep, #050505); font-size: 9px; font-weight: 700; letter-spacing: .04em; }
  .affiliate-name { min-width: 0; }
  .affiliate-name strong, .affiliate-name small { display: block; overflow: hidden; text-overflow: ellipsis; }
  .affiliate-name strong { color: var(--term-text, #e8e8e8); font-size: 12px; font-weight: 600; }
  .affiliate-toggle:hover strong { color: var(--term-accent, #00cc66); }
  .affiliate-name small { margin-top: 2px; color: var(--term-text-4, #666); font-size: 10px; }
  .number { font-variant-numeric: tabular-nums; }
  [data-metric="volumeUsd"] { color: var(--term-text, #e8e8e8); font-weight: 600; }
  [data-metric="tcFeesUsd"] { color: var(--term-amber, #f2be36); font-weight: 600; }
  [data-metric="affiliateFeesUsd"] { color: var(--term-accent, #00cc66); font-weight: 600; }
  .empty-row { height: 100px; color: var(--term-text-4, #666); text-align: center; letter-spacing: .08em; }

  /* Expanded Row Drawer */
  .detail-row > td { height: auto; padding: 0; background: var(--term-surface-deep, #050505); text-align: left; white-space: normal; }
  .detail-panel { position: sticky; left: 0; width: 100cqw; max-width: 100cqw; box-sizing: border-box; padding: 16px 18px 14px; }
  .detail-heading { justify-content: space-between; gap: 20px; padding-bottom: 12px; border-bottom: 1px solid var(--term-border-faint, #111); }
  .detail-kicker { color: var(--term-accent, #00cc66); font-size: 10px; letter-spacing: .12em; }
  h3 { margin: 5px 0 0; color: var(--term-text, #e8e8e8); font-size: 12px; letter-spacing: .08em; }
  .range-copy { text-align: right; color: var(--term-text-3, #777); font-size: 10px; }
  .range-copy b { display: block; margin-top: 4px; color: var(--term-info, #5588cc); font-size: 10px; }
  .chart-controls { flex-wrap: wrap; gap: 6px 14px; min-height: 44px; margin-bottom: 6px; }
  .zoom-buttons .reset { color: var(--term-info, #5588cc); }
  .zoom-hint { margin-left: auto; color: var(--term-text-5, #555); font: 10px var(--term-font-mono, 'JetBrains Mono', monospace); }
  .chart-state.error { min-height: 120px; border: 1px solid var(--term-border-faint, #111); color: var(--term-error, #dc3545); }
  .chart-state button { margin-left: 9px; border: 0; background: none; color: inherit; cursor: pointer; text-decoration: underline; }
  .history-sync { margin-bottom: 6px; padding: 6px 9px; border-left: 2px solid var(--term-info, #5588cc); background: rgba(85, 136, 204, .06); color: var(--term-info, #5588cc); font: 10px var(--term-font-mono, 'JetBrains Mono', monospace); }
  .rolling-note { padding: 4px 0 8px; color: var(--term-text-3, #777); font: 11px var(--term-font-mono); }
  .chart-frame { width: 100%; max-width: 100%; box-sizing: border-box; padding: 6px 6px 0; overflow: hidden; border: 1px solid var(--term-border-faint, #111); background: var(--term-surface, #0a0a0a); }
  .coverage-warning-line { margin-top: 7px; padding: 6px 8px; border-left: 2px solid var(--term-amber, #d4a017); color: var(--term-amber, #d4a017); font: 10px var(--term-font-mono, 'JetBrains Mono', monospace); }
  .detail-foot { flex-wrap: wrap; gap: 7px 18px; padding-top: 10px; color: var(--term-text-4, #666); font-size: 10px; letter-spacing: .05em; }
  .foot-blue { color: var(--term-info, #5588cc); }
  .foot-amber { color: var(--term-amber, #f2be36); }
  .foot-green { color: var(--term-accent, #00cc66); }
  .foot-white { color: var(--term-text, #e8e8e8); }

  .table-foot { flex-wrap: wrap; justify-content: space-between; gap: 8px 18px; min-height: 39px; padding: 6px 16px; border-top: 1px solid var(--term-border-faint, #111); color: var(--term-text-4, #666); font-size: 10px; letter-spacing: .06em; }
  .foot-toggle { min-height: 26px; padding: 2px 8px; color: var(--term-accent, #00cc66); border-color: var(--term-border, #1a1a1a); }

  .method-line { flex-wrap: wrap; gap: 10px 18px; margin-top: 14px; padding: 10px 0; border-top: 1px solid var(--term-border-faint, #111); color: var(--term-text-5, #555); font-size: 10px; }
  .method-line span:first-child { color: var(--term-accent, #00cc66); font-weight: 800; }

  @container (max-width: 900px) {
    .panel-heading { align-items: flex-start; flex-direction: column; gap: 12px; }
    .table-controls { width: 100%; justify-content: flex-start; gap: 8px 14px; }
    .search-control { flex: 1 1 224px; min-width: 0; }
    .search-control input { flex: 1; min-width: 0; min-height: 40px; }
    .table-scroll { overflow: visible; }
    table { min-width: 0; }
    .group-row { display: none; }
    .column-row th { top: 0; }
    .column-row th:first-child { width: 32%; }
    .sort-button { min-height: 42px; padding: 5px 7px; gap: 3px; letter-spacing: 0; }
    .sort-button span { white-space: normal; }
    .sort-button:not(.active) i { display: none; }
    .affiliate-row td.number { height: 48px; padding: 5px 7px; }
    .affiliate-row .affiliate-cell { position: static; height: 48px; width: auto; }
    .affiliate-toggle {
      grid-template-columns: 2ch 10px 22px minmax(0, 1fr);
      gap: 5px;
      min-height: 48px;
      padding: 5px 8px;
    }
    .affiliate-metrics {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(118px, 1fr));
      gap: 12px;
      margin: 0 0 14px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--term-border);
    }
    .affiliate-metrics dt { color: var(--term-text-3); font-size: 10px; letter-spacing: .04em; }
    .affiliate-metrics dd { margin: 5px 0 0; font-size: 12px; overflow-wrap: anywhere; }
    .detail-panel { width: 100%; max-width: 100%; padding: 12px 10px; }
    .detail-kicker { overflow-wrap: anywhere; }
  }

  @container (max-width: 649px) {
    .row-number { display: none; }
    .column-row th:first-child { width: 35%; }
    .affiliate-toggle { grid-template-columns: 9px 18px minmax(0, 1fr); gap: 4px; padding: 5px; }
    .affiliate-toggle img, .logo-fallback { width: 18px; height: 18px; }
    .affiliate-name strong {
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      line-clamp: 2;
      white-space: normal;
      overflow-wrap: anywhere;
      line-height: 1.2;
    }
    .affiliate-row td.number, .sort-button { padding-inline: 4px; }
    .column-row th:first-child .sort-button { padding-left: 6px; }
    .sort-button { font-size: 10px; }
  }

  @container (max-width: 489px) {
    .column-row th:first-child { width: 38%; }
    .affiliate-row td.number { font-size: 11px; }
    .table-controls { gap: 6px; }
  }

  @container (max-width: 344px) {
    .column-row th:first-child { width: 44%; }
  }

  @media (max-width: 1120px) {
    .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }

  @media (max-width: 900px) {
    .terminal-header { align-items: flex-start; flex-direction: column; }
    .header-telemetry { align-items: flex-start; }
    .status-pills, .freshness-meta { justify-content: flex-start; }
    .zoom-hint { width: 100%; margin-left: 0; }
  }

  @media (max-width: 640px) {
    .search-control input { font-size: 16px; }
    .affiliates-page { width: calc(100% - 24px); padding-top: 14px; }
    .kpi-card { padding: 10px; }
    .kpi-value { font-size: clamp(16px, 5vw, 22px); }
    .panel-heading { padding: 12px; }
    .control-group, .btn-group, .range-buttons, .zoom-buttons { min-width: 0; max-width: 100%; flex-wrap: wrap; }
    .control-group { width: 100%; }
    .btn-group button, .range-buttons button, .zoom-buttons button, .refresh-btn, .foot-toggle, .kpi-toggle { min-height: 40px; }
    .detail-heading { align-items: flex-start; flex-direction: column; }
    .range-copy { text-align: left; }
  }
</style>
