<script>
  import CompactTableSort from './components/CompactTableSort.svelte';
  import { formatLocalDateTime, localTimeZone } from './utils/datetime.js';
  import { onDestroy, onMount } from 'svelte';
  import { subscribeLiveStream } from './api/chain-stream.js';
  import { createVisiblePoll } from './utils/visible-poll.js';
  import RangeSummary from './charts/RangeSummary.svelte';
  import TimeSeriesChart from './charts/TimeSeriesChart.svelte';
  import { toggleHiddenChartTrend } from './charts/terminal.js';
  import TerminalAlert from './components/terminal/TerminalAlert.svelte';
  import { getAssetLogo, getChainLogo } from './constants/assets.js';
  import { fetchPoolAnalysis, fetchPoolAnalysisSeries } from './pool-analysis/api.js';
  import { buildPoolAnalysisOption, poolAnalysisChartSeries } from './pool-analysis/charts.js';
  import DayDetail from './financials/DayDetail.svelte';
  import { financialDetailPicker, selectFinancialDetailDay } from './financials/day-selection.js';

  import {
    POOL_ANALYSIS_RANGES,
    POOL_ANALYSIS_TABLE_PERIODS,
    aggregatePoolsByChain,
    baseToNumber,
    combinePoolAnalysisSeries,
    filterPoolAnalysisRows,
    formatPoolAnalysisNumber,
    formatPoolAnalysisPercent,
    formatPoolAnalysisTurnover,
    formatPoolAnalysisUsd,
    normalizePoolAnalysisSeries,
    normalizePoolAnalysisSummary,
    poolAnalysisActivityStatus,
    poolAnalysisColumns,
    poolAnalysisLayout,
    poolAnalysisLineMetric,
    poolAnalysisPeriodDescription,
    poolAnalysisWindowLabel,
    selectPoolAnalysisPeriod,
    sortPoolAnalysisRows
  } from './pool-analysis/model.js';

  const REFRESH_MS = 2 * 60 * 1000;
  const RESORT_DEBOUNCE_MS = 30_000;
  const JITTER_MIN_MS = 150;
  const JITTER_MAX_MS = 500;
  const MAX_SERIES_CACHE_ENTRIES = 64;
  const FALLBACK_LOGO = '/assets/coins/fallback-logo.svg';
  let payload = null;
  let selectedAsset = '';
  let selectedDay = '';
  let chartGrain = 'day';
  const detailTimeZone = localTimeZone();
  $: dayPicker = financialDetailPicker({ timeZone: detailTimeZone });
  function selectDay(day, source = 'picker') {
    selectedDay = selectFinancialDetailDay(day, { timeZone: detailTimeZone, source });
  }
  let selectedSeries = null;
  let rangeId = '30d';
  let lineMetricId = 'cumulativeFees';
  let hidden = [];
  let rollingAverages = [];
  let rollingHistory = null;
  let rollingLoading = false;
  let rollingError = '';
  let rollingAsset = '';
  let rollingController;
  let rollingSequence = 0;
  let tablePeriodId = '24h';
  let search = '';
  let matrixWidth = 1000;
  let statusFilter = 'available';
  let groupBy = 'asset';
  let sort = { column: 'depthUsd', direction: 'desc' };
  let loading = true;
  let refreshing = false;
  let summaryError = '';
  let seriesLoading = false;
  let seriesError = '';
  let zoomWindow = null;
  let streamState = 'connecting';
  let lastRevision = '';
  let summaryGeneration = 0;
  let summaryController;
  let streamSubscription;
  let refreshPoll;
  let pendingRefreshTimer;
  let pendingTargetRevision = '';
  let pendingForceRerun = false;
  let resortTimer;
  let pinnedAssetOrder = [];
  let lastResortAt = 0;
  let lastSortSignature = '';
  let resortEpoch = 0;
  let seriesController;
  let seriesSequence = 0;
  const seriesCache = new Map();

  function extractBaseRevision(data) {
    return String(
      data?.model_revision
      || data?.live?.model_revision
      || data?.live?.base_cutoff
      || data?.as_of
      || ''
    );
  }

  function scheduleDebouncedResort(remainingMs) {
    if (typeof window === 'undefined' || resortTimer) return;
    resortTimer = window.setTimeout(() => {
      resortTimer = null;
      lastResortAt = 0;
      resortEpoch += 1;
    }, Math.max(50, remainingMs));
  }

  function orderTablePools(rows, currentSort, periodId, query, status, mode, _epoch) {
    const filtered = filterPoolAnalysisRows(rows, { search: query, status });
    const signature = `${mode}:${currentSort.column}:${currentSort.direction}:${periodId}:${String(query || '').trim().toUpperCase()}:${status}`;
    const now = Date.now();
    const shouldSortNow = !pinnedAssetOrder.length
      || signature !== lastSortSignature
      || !lastResortAt
      || (now - lastResortAt) >= RESORT_DEBOUNCE_MS;

    if (shouldSortNow) {
      if (resortTimer && typeof window !== 'undefined') {
        window.clearTimeout(resortTimer);
        resortTimer = null;
      }
      const sorted = sortPoolAnalysisRows(filtered, currentSort);
      pinnedAssetOrder = sorted.map((row) => row.asset);
      lastSortSignature = signature;
      lastResortAt = now;
      return sorted;
    }

    const byAsset = new Map(filtered.map((row) => [row.asset, row]));
    const ordered = [];
    const placed = new Set();
    for (const asset of pinnedAssetOrder) {
      const row = byAsset.get(asset);
      if (row) {
        ordered.push(row);
        placed.add(asset);
      }
    }
    const extras = filtered.filter((row) => !placed.has(row.asset));
    if (extras.length) {
      ordered.push(...sortPoolAnalysisRows(extras, currentSort));
      pinnedAssetOrder = ordered.map((row) => row.asset);
    }
    scheduleDebouncedResort(RESORT_DEBOUNCE_MS - (now - lastResortAt));
    return ordered;
  }

  $: dashboard = normalizePoolAnalysisSummary(payload || {});
  $: currentBaseRevision = extractBaseRevision(payload);
  $: liveMeta = payload?.live && typeof payload.live === 'object' ? payload.live : null;
  $: liveOverlayActive = Boolean(liveMeta?.active);
  $: liveThroughTime = liveMeta?.through_time || dashboard.period?.through_time || null;
  $: liveThroughHeight = Number.isFinite(Number(liveMeta?.through_height)) && Number(liveMeta?.through_height) > 0
    ? Math.trunc(Number(liveMeta.through_height))
    : null;
  $: liveBaseCutoff = liveMeta?.base_cutoff || dashboard.period?.base_cutoff || null;
  $: depthAsOf = payload?.depth_as_of || liveMeta?.depth_as_of || null;
  $: rawPeriodByAsset = new Map(
    (Array.isArray(payload?.pools) ? payload.pools : []).map((row) => [
      String(row?.asset || '').toUpperCase(),
      row?.period_metrics?.[tablePeriodId] || null
    ])
  );
  $: tablePeriod = POOL_ANALYSIS_TABLE_PERIODS.find((period) => period.id === tablePeriodId)
    || POOL_ANALYSIS_TABLE_PERIODS[2];
  $: rollingPeriods = dashboard.period.mode === 'rolling';
  $: bucketedPeriods = dashboard.period.mode === 'bucketed';
  $: timedPeriods = rollingPeriods || bucketedPeriods;
  $: tableColumns = poolAnalysisColumns(tablePeriodId, groupBy);
  $: layout = poolAnalysisLayout(tableColumns, matrixWidth, sort.column);
  $: feesInDetails = layout.details.some(column => column.id === 'periodFeesUsd');
  $: tablePools = dashboard.pools.map((pool) => selectPoolAnalysisPeriod(pool, tablePeriodId));
  $: statusPools = filterPoolAnalysisRows(tablePools, { status: statusFilter });
  $: sourceRows = groupBy === 'chain'
    ? aggregatePoolsByChain(statusPools, tablePeriodId)
    : tablePools;
  $: filteredPools = orderTablePools(
    sourceRows,
    sort,
    tablePeriodId,
    search,
    groupBy === 'chain' ? 'all' : statusFilter,
    groupBy,
    resortEpoch
  );
  $: fallbackCount = filteredPools.filter((pool) => poolAnalysisActivityStatus(pool, dashboard.period) === 'FALLBACK').length;
  $: displayedPoints = selectedSeries?.asset === selectedAsset ? selectedSeries.points : [];
  $: lineMetric = poolAnalysisLineMetric(lineMetricId);
  $: rollingPoints = rollingHistory?.asset === selectedAsset ? rollingHistory.points : [];
  $: if (rollingAverages.length && selectedSeries?.asset === selectedAsset) {
    loadRollingHistory(selectedAsset, selectedSeries);
  }

  function randomJitterMs(minMs = JITTER_MIN_MS, maxMs = JITTER_MAX_MS) {
    const span = Math.max(0, maxMs - minMs);
    return minMs + Math.floor(Math.random() * (span + 1));
  }

  function scheduleSilentRefresh(delayMs = randomJitterMs(), targetRevision = '') {
    if (targetRevision) {
      pendingTargetRevision = targetRevision;
    } else {
      pendingTargetRevision = '';
    }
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

  onMount(() => {
    // Subscribe before initial HTTP fetch so model_ready hints arriving during
    // initial load are never missed.
    streamSubscription = subscribeLiveStream({
      models: ['pool-analysis:v2'],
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
    if (resortTimer && typeof window !== 'undefined') window.clearTimeout(resortTimer);
    summaryController?.abort();
    seriesController?.abort();
    cancelRollingHistory();
  });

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
      const nextPayload = await fetchPoolAnalysis({
        forceRefresh,
        signal: summaryController.signal
      });
      if (generation !== summaryGeneration) return;
      const previousRevision = extractBaseRevision(payload);
      payload = nextPayload;
      const nextRevision = extractBaseRevision(nextPayload);
      if (nextRevision) lastRevision = nextRevision;
      summaryError = '';
      if (selectedAsset && nextRevision && nextRevision !== previousRevision) {
        void loadSelectedSeries(selectedAsset, rangeId, true, {
          silent: true,
          revision: nextRevision
        });
        if (rollingAverages.length && rangeId !== 'all') {
          void loadRollingHistory(selectedAsset, null, true, { revision: nextRevision });
        }
      }
    } catch (error) {
      if (error?.name !== 'AbortError' && generation === summaryGeneration) {
        summaryError = error?.message || 'Pool Analysis snapshot could not be loaded';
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

  function cacheKey(asset, range, revision = currentBaseRevision, mode = groupBy, status = statusFilter) {
    return mode === 'chain'
      ? `chain:${asset}|${status}|${range}|${revision || 'init'}`
      : `${asset}|${range}|${revision || 'init'}`;
  }

  function setSeriesCache(asset, range, revision, value, mode = groupBy, status = statusFilter) {
    const prefix = mode === 'chain'
      ? `chain:${asset}|${status}|${range}|`
      : `${asset}|${range}|`;
    for (const existingKey of seriesCache.keys()) {
      if (existingKey.startsWith(prefix)) seriesCache.delete(existingKey);
    }
    if (seriesCache.size >= MAX_SERIES_CACHE_ENTRIES) {
      const oldestKey = seriesCache.keys().next().value;
      if (oldestKey) seriesCache.delete(oldestKey);
    }
    seriesCache.set(cacheKey(asset, range, revision, mode, status), value);
  }

  async function fetchMemberAssetSeries(memberAsset, range, { forceRefresh, signal, revision }) {
    const memberKey = cacheKey(memberAsset, range, revision, 'asset');
    const cached = !forceRefresh ? seriesCache.get(memberKey) : null;
    if (cached) return { result: cached, resolvedRevision: revision };
    const raw = await fetchPoolAnalysisSeries(memberAsset, range, { forceRefresh, signal });
    const result = normalizePoolAnalysisSeries(raw);
    const resolvedRevision = raw?.model_revision || revision || currentBaseRevision;
    setSeriesCache(memberAsset, range, resolvedRevision, result, 'asset');
    return { result, resolvedRevision };
  }

  async function fetchChainAggregatedSeries(chain, range, { forceRefresh, signal, revision }) {
    const chainRow = sourceRows.find((row) => row.asset === chain) || filteredPools.find((row) => row.asset === chain);
    const members = Array.isArray(chainRow?.memberAssets) ? chainRow.memberAssets : [];
    if (!members.length) {
      return { result: combinePoolAnalysisSeries(chain, [], range), resolvedRevision: revision };
    }
    const results = new Array(members.length);
    let cursor = 0;
    const concurrency = Math.min(4, members.length);
    async function worker() {
      while (cursor < members.length) {
        const idx = cursor++;
        results[idx] = await fetchMemberAssetSeries(members[idx], range, { forceRefresh, signal, revision });
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    const memberSeries = results.map((entry) => entry?.result).filter(Boolean);
    const resolvedRevision = results.find((entry) => entry?.resolvedRevision)?.resolvedRevision || revision || currentBaseRevision;
    return { result: combinePoolAnalysisSeries(chain, memberSeries, range), resolvedRevision };
  }

  async function loadSelectedSeries(asset, range, forceRefresh = false, options = {}) {
    const mode = options.mode ?? groupBy;
    const status = options.status ?? statusFilter;
    const revision = options.revision ?? currentBaseRevision;
    const silent = Boolean(options.silent);
    const key = cacheKey(asset, range, revision, mode, status);
    const cached = !forceRefresh ? seriesCache.get(key) : null;
    if (cached) {
      selectedSeries = cached;
      seriesError = '';
      return;
    }
    const sequence = ++seriesSequence;
    seriesController?.abort();
    seriesController = new AbortController();
    if (!silent || selectedSeries?.asset !== asset) seriesLoading = true;
    if (!silent) seriesError = '';
    try {
      const { result, resolvedRevision } = mode === 'chain'
        ? await fetchChainAggregatedSeries(asset, range, { forceRefresh, signal: seriesController.signal, revision })
        : await fetchMemberAssetSeries(asset, range, { forceRefresh, signal: seriesController.signal, revision });
      if (sequence !== seriesSequence || asset !== selectedAsset || range !== rangeId || mode !== groupBy) return;
      setSeriesCache(asset, range, resolvedRevision, result, mode, status);
      selectedSeries = result;
      seriesError = '';
    } catch (error) {
      if (error?.name !== 'AbortError' && sequence === seriesSequence) {
        seriesError = error?.message || (mode === 'chain' ? 'Chain daily history could not be loaded' : 'Pool daily history could not be loaded');
      }
    } finally {
      if (sequence === seriesSequence) seriesLoading = false;
    }
  }

  function setGroupBy(nextMode) {
    if (nextMode === groupBy) return;
    groupBy = nextMode;
    selectedDay = '';
    chartGrain = 'day';
    seriesController?.abort();
    selectedAsset = '';
    selectedSeries = null;
    seriesError = '';
    zoomWindow = null;
    cancelRollingHistory();
    rollingHistory = null;
    pinnedAssetOrder = [];
    lastResortAt = 0;
    if (nextMode === 'chain' && (sort.column === 'priceUsd' || sort.column === 'oraclePriceUsd')) {
      sort = { column: 'depthUsd', direction: 'desc' };
    }
  }

  function setStatusFilter(nextStatus) {
    if (nextStatus === statusFilter) return;
    statusFilter = nextStatus;
    if (groupBy === 'chain' && selectedAsset) {
      selectedDay = '';
      zoomWindow = null;
      cancelRollingHistory();
      rollingHistory = null;
      void loadSelectedSeries(selectedAsset, rangeId, false, { mode: 'chain', status: nextStatus });
    }
  }

  async function inspectMemberPool(memberAsset) {
    if (!memberAsset) return;
    setGroupBy('asset');
    selectedAsset = memberAsset;
    rangeId = '30d';
    await loadSelectedSeries(memberAsset, rangeId, false, { mode: 'asset' });
  }

  async function togglePool(asset) {
    selectedDay = '';
    chartGrain = 'day';
    cancelRollingHistory();
    rollingHistory = null;
    if (selectedAsset === asset) {
      seriesController?.abort();
      selectedAsset = '';
      selectedSeries = null;
      seriesError = '';
      zoomWindow = null;
      return;
    }
    selectedAsset = asset;
    selectedSeries = null;
    rangeId = '30d';
    zoomWindow = null;
    await loadSelectedSeries(asset, rangeId);
  }

  async function selectRange(nextRange) {
    if (!selectedAsset || nextRange === rangeId && !seriesError) return;
    rangeId = nextRange;
    zoomWindow = null;
    await loadSelectedSeries(selectedAsset, nextRange);
  }

  function selectLineMetric(id) {
    lineMetricId = id;
  }

  function toggleSeries(id) {
    hidden = toggleHiddenChartTrend(hidden, id);
  }

  function toggleRollingAverage(id) {
    rollingAverages = toggleHiddenChartTrend(rollingAverages, id);
  }

  function cancelRollingHistory() {
    rollingSequence += 1;
    rollingController?.abort();
    rollingLoading = false;
    rollingAsset = '';
    rollingError = '';
  }

  async function loadRollingHistory(asset, currentSeries, forceRefresh = false, options = {}) {
    const mode = options.mode ?? groupBy;
    const status = options.status ?? statusFilter;
    const revision = options.revision ?? currentBaseRevision;
    const cached = !forceRefresh && currentSeries?.range === 'all'
      ? currentSeries
      : !forceRefresh
        ? seriesCache.get(cacheKey(asset, 'all', revision, mode, status))
        : null;
    if (cached) {
      cancelRollingHistory();
      rollingHistory = cached;
      return;
    }
    if (!forceRefresh && rollingLoading && rollingAsset === `${mode}:${asset}`) return;
    cancelRollingHistory();
    const sequence = rollingSequence;
    rollingAsset = `${mode}:${asset}`;
    rollingController = new AbortController();
    rollingLoading = true;
    try {
      const { result, resolvedRevision } = mode === 'chain'
        ? await fetchChainAggregatedSeries(asset, 'all', { forceRefresh, signal: rollingController.signal, revision })
        : await fetchMemberAssetSeries(asset, 'all', { forceRefresh, signal: rollingController.signal, revision });
      if (sequence !== rollingSequence || asset !== selectedAsset || mode !== groupBy) return;
      setSeriesCache(asset, 'all', resolvedRevision, result, mode, status);
      rollingHistory = result;
    } catch (error) {
      if (error?.name !== 'AbortError' && sequence === rollingSequence) {
        rollingError = error?.message || 'Rolling-average history could not be loaded';
      }
    } finally {
      if (sequence === rollingSequence) rollingLoading = false;
    }
  }

  function resetZoom() {
    zoomWindow = null;
  }

  function selectSort(columnId) {
    const column = tableColumns.find((candidate) => candidate.id === columnId);
    if (!column || column.sortable === false) return;
    if (resortTimer && typeof window !== 'undefined') {
      window.clearTimeout(resortTimer);
      resortTimer = null;
    }
    lastResortAt = 0;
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

  function detailId(asset) {
    return `pool-analysis-${asset.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
  }

  function displayTimestamp(value) {
    return formatLocalDateTime(value);
  }

  function streamStateLabel(state) {
    if (state === 'live') return 'LIVE';
    if (state === 'reconnecting') return 'RECONNECTING';
    if (state === 'connecting') return 'CONNECTING';
    if (state === 'paused') return 'PAUSED';
    return 'POLLING';
  }

  function periodBounds(pool) {
    if (!timedPeriods) return '';
    const rawPeriod = pool.isChainGroup ? null : rawPeriodByAsset.get(pool.asset);
    const label = (rawPeriod?.live_overlay || pool.liveOverlay)
      ? 'LIVE ROLLING'
      : poolAnalysisWindowLabel(pool, dashboard.period);
    const state = pool.periodIncomplete ? 'INCOMPLETE · ' : pool.periodStale ? 'STALE · ' : '';
    return `${label} · ${state}${displayTimestamp(pool.windowStart)} → ${displayTimestamp(pool.windowEnd)}`;
  }

  function chainMemberPreview(chainRow) {
    const members = Array.isArray(chainRow?.memberPools) ? chainRow.memberPools : [];
    if (!members.length) return '';
    if (members.length === 1) return members[0].asset;
    const shown = members.slice(0, 3).map((m) => m.symbol).join(' · ');
    return members.length > 3 ? `${shown} +${members.length - 3}` : shown;
  }

  function chainLogo(chain) {
    return getChainLogo(chain) || FALLBACK_LOGO;
  }

  function displayDay(value) {
    const parsed = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(parsed.getTime())
      ? parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
      : '—';
  }

  function poolLogo(asset) {
    return getAssetLogo(asset) || FALLBACK_LOGO;
  }

  function useFallbackLogo(event) {
    if (event.currentTarget?.src?.endsWith(FALLBACK_LOGO)) return;
    event.currentTarget.src = FALLBACK_LOGO;
  }

  function balanceLabel(base, symbol) {
    const amount = baseToNumber(base);
    return amount === null ? '—' : `${formatPoolAnalysisNumber(amount, { compact: true })} ${symbol}`;
  }

  function metricTitle(id, pool) {
    if (id === 'priceUsd') return formatPoolAnalysisUsd(pool.priceUsd);
    if (['oraclePriceUsd', 'depthUsd', 'balanceRuneBase'].includes(id)) return undefined;
    const estimate = id === 'periodFeesUsd' && pool.usdFeeEstimate;
    return periodBounds(pool) + (estimate ? ' · USD fees use each source interval’s mean RUNE price' : '');
  }
</script>

{#snippet metric(id, pool, activityStatus)}
  {#if id === 'oraclePriceUsd'}
    <span class="oracle-cell">
      {formatPoolAnalysisUsd(pool.oraclePriceUsd)}
      <small class:positive={pool.oracleDeviationPercent > 0} class:negative={pool.oracleDeviationPercent < 0}>
        {formatPoolAnalysisPercent(pool.oracleDeviationPercent)}
      </small>
    </span>
  {:else if id === 'balanceRuneBase'}
    <span class="balance-cell">
      {pool.isChainGroup && pool.balanceAssetBase === null
        ? pool.poolCount + ' POOLS'
        : balanceLabel(pool.balanceAssetBase, pool.singleSymbol || pool.symbol)}
      <small>{balanceLabel(pool.balanceRuneBase, 'RUNE')}</small>
    </span>
  {:else if id === 'periodFeesUsd'}
    <span class="fee-value">
      {formatPoolAnalysisUsd(pool.periodFeesUsd, { compact: true })}
      {#if activityStatus}<small class="activity-status">{activityStatus}</small>{/if}
      {#if !timedPeriods && pool.coverage.missingDays > 0}<small>{pool.coverage.observedDays}/{pool.coverage.expectedDays}D</small>{/if}
    </span>
  {:else if id === 'volumeDepthPercent'}
    {formatPoolAnalysisTurnover(pool.volumeDepthPercent, tablePeriodId)}
  {:else if id.endsWith('Percent')}
    {formatPoolAnalysisPercent(pool[id])}
  {:else}
    {formatPoolAnalysisUsd(pool[id], { compact: id !== 'priceUsd' })}
  {/if}
{/snippet}

<svelte:head>
  <title>THORChain Pool Analysis | BooneTools</title>
  <meta name="description" content="Compare THORChain pool liquidity, volume, pool-generated liquidity fees, annualized fee rates, and all-time daily fee history." />
</svelte:head>

<main class="pool-analysis">
  <header class="terminal-header">
    <div>
      <span class="eyebrow">THORCHAIN · LIQUIDITY INTELLIGENCE</span>
      <h1>POOL ANALYSIS</h1>
      <p>Current total pool liquidity and pricing consolidated with selectable pool-generated liquidity fees.</p>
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
          class="status-pill model-pill"
          class:refreshing
          class:stale={dashboard.stale}
          class:live={!dashboard.stale && liveOverlayActive}
          title="Authoritative server read-model state"
        >
          <span class="status-dot"></span>
          <span>{refreshing ? 'RECONCILING' : dashboard.stale ? 'STALE MODEL' : liveOverlayActive ? 'LIVE OVERLAY' : '15M SNAPSHOT'}</span>
        </span>
      </div>
      <div class="freshness-meta">
        <span>THROUGH · {displayTimestamp(liveThroughTime || dashboard.asOf)}{liveThroughHeight ? ` · BLK ${formatPoolAnalysisNumber(liveThroughHeight, { maximumFractionDigits: 0 })}` : ''}</span>
        {#if depthAsOf}
          <span>DEPTH AS OF · {displayTimestamp(depthAsOf)}</span>
        {/if}
      </div>
    </div>
  </header>

  {#if summaryError}
    <TerminalAlert tone="err" tag="ERR">
      {summaryError} <button class="inline-action" on:click={() => loadSummary(true)}>retry</button>
    </TerminalAlert>
  {/if}
  {#if dashboard.stale}
    <TerminalAlert tone="warn" tag="STALE">Serving the last successful Pool Analysis snapshot.</TerminalAlert>
  {/if}
  {#each dashboard.warnings as warning}
    <TerminalAlert tone="warn" tag="DATA">{warning}</TerminalAlert>
  {/each}

  <section class="table-panel" bind:clientWidth={matrixWidth} aria-labelledby="pool-table-title">
    <div class="panel-heading">
      <div>
        <span class="section-index">[01]</span>
        <h2 id="pool-table-title">POOL PERFORMANCE MATRIX</h2>
        <p>Activity covers {poolAnalysisPeriodDescription(dashboard.period, tablePeriodId, { liveActive: liveOverlayActive })}{rollingPeriods ? ' through each pool’s reported cutoff' : ''}. Pricing and two-sided depth are current.</p>
      </div>
      <div class="table-controls">
        <div class="controls-row">
          <div class="group-control" role="group" aria-label="Group by asset or chain">
            <button
              type="button"
              class="line-metric-switch"
              role="switch"
              aria-label="Group by chain instead of asset"
              aria-checked={groupBy === 'chain'}
              on:click={() => setGroupBy(groupBy === 'chain' ? 'asset' : 'chain')}
            >
              <span class:active={groupBy === 'asset'}>ASSET</span>
              <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
              <span class:active={groupBy === 'chain'}>CHAIN</span>
            </button>
          </div>
          <div class="period-picker">
            <span>WINDOW</span>
            <div class="period-control" role="group" aria-label="Table activity period">
              {#each POOL_ANALYSIS_TABLE_PERIODS as period}
                <button
                  class:active={tablePeriodId === period.id}
                  aria-pressed={tablePeriodId === period.id}
                  on:click={() => tablePeriodId = period.id}
                >[{period.label}]</button>
              {/each}
            </div>
          </div>
        </div>
        <div class="controls-row">
          <label class="search-control">
            <span>FILTER</span>
            <input bind:value={search} type="search" placeholder={groupBy === 'chain' ? 'ETH / BTC' : 'BTC.BTC'} aria-label={groupBy === 'chain' ? 'Filter chains' : 'Filter pools'} />
          </label>
          <div class="status-control" role="group" aria-label="Pool status">
            {#each ['available', 'staged', 'all'] as status}
              <button
                class:active={statusFilter === status}
                aria-pressed={statusFilter === status}
                on:click={() => setStatusFilter(status)}
              >[{status.toUpperCase()}]</button>
            {/each}
          </div>
          <CompactTableSort columns={tableColumns} {sort} {selectSort} />
        </div>
      </div>
    </div>

    {#if fallbackCount > 0}
      <TerminalAlert tone="warn" tag="FALLBACK">
        The trailing {tablePeriod.label} window is unavailable for {fallbackCount} displayed {groupBy === 'chain' ? (fallbackCount === 1 ? 'chain' : 'chains') : (fallbackCount === 1 ? 'pool' : 'pools')}.
        Marked rows use completed UTC {tablePeriod.days === 1 ? 'day totals' : 'days'}. Expand a row for the exact dates.
      </TerminalAlert>
    {/if}

    {#if loading && !dashboard.pools.length}
      <div class="loading-state" aria-live="polite">▓░░░░ SYNCING POOL SNAPSHOT<span>_</span></div>
    {:else}
      <div class="table-scroll">
        <table class:chain-mode={groupBy === 'chain'}>
          <thead>
            <tr class="group-row">
              <th colspan="1">{groupBy === 'chain' ? 'CHAIN' : 'POOL'}</th>
              {#if groupBy === 'asset'}
                <th colspan="2">PRICING</th>
              {/if}
              <th colspan="2">LIQUIDITY</th>
              <th colspan="5">ACTIVITY · {rollingPeriods ? 'ROLLING ' : ''}{tablePeriod.label}</th>
              <th colspan="1">ANNUALIZED</th>
            </tr>
            <tr class="column-row">
              {#each layout.visible as column (column.id)}
                <th aria-sort={column.sortable === false ? undefined : sortAria(column.id)}>
                  {#if column.sortable === false}
                    <span class="static-head" title={column.description || column.label}>{column.label}</span>
                  {:else}
                    <button
                      class="sort-button"
                      class:active={sort.column === column.id}
                      title={column.description || column.label}
                      on:click={() => selectSort(column.id)}
                    >
                      <span>{column.label}</span><i>{sortIndicator(column.id)}</i>
                    </button>
                  {/if}
                </th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each filteredPools as pool, index (`${groupBy}:${pool.asset}`)}
              {@const activityStatus = poolAnalysisActivityStatus(pool, dashboard.period)}
              <tr class="pool-row" class:expanded={selectedAsset === pool.asset}>
                <td class="pool-cell" data-label={groupBy === 'chain' ? 'CHAIN' : 'POOL'}>
                  <button
                    class="pool-toggle"
                    aria-expanded={selectedAsset === pool.asset}
                    aria-controls={detailId(pool.asset)}
                    on:click={() => togglePool(pool.asset)}
                  >
                    <span class="row-number">{String(index + 1).padStart(2, '0')}</span>
                    <span class="chevron">{selectedAsset === pool.asset ? '▾' : '▸'}</span>
                    <img src={groupBy === 'chain' ? chainLogo(pool.chain) : poolLogo(pool.asset)} alt="" on:error={useFallbackLogo} />
                    <span class="pool-name">
                      <strong>{pool.symbol}</strong>
                      {#if pool.isChainGroup}
                        <small>{pool.poolCount} {pool.poolCount === 1 ? 'POOL' : 'POOLS'} · {chainMemberPreview(pool)}</small>
                      {:else}
                        <small>{pool.asset}</small>
                      {/if}
                    </span>
                    {#if !pool.isChainGroup && pool.status.toLowerCase() === 'staged'}<em>STAGED</em>{/if}
                    {#if feesInDetails && activityStatus}<em>{activityStatus}</em>{/if}
                  </button>
                </td>
                {#each layout.visible.slice(1) as column (column.id)}
                  <td class="number" class:coverage-warning={column.id === 'periodFeesUsd' && (Boolean(activityStatus) || pool.coverage.missingDays > 0)}
                    title={metricTitle(column.id, pool)}>
                    {@render metric(column.id, pool, activityStatus)}
                  </td>
                {/each}
              </tr>
              {#if selectedAsset === pool.asset}
                {@const detailSwapAsset = pool.isChainGroup ? (pool.poolCount === 1 ? pool.memberAssets[0] : '') : pool.asset}
                <tr class="detail-row">
                  <td colspan={layout.visible.length}>
                    <section id={detailId(pool.asset)} class="detail-panel" aria-label={`${pool.asset} daily volume and fees`}>
                      {#if layout.details.length}
                        <dl class="pool-metrics">
                          {#each layout.details as column (column.id)}
                            <div>
                              <dt>{column.label}</dt>
                              <dd class="number" class:coverage-warning={column.id === 'periodFeesUsd' && (Boolean(activityStatus) || pool.coverage.missingDays > 0)}>
                                {@render metric(column.id, pool, activityStatus)}
                              </dd>
                            </div>
                          {/each}
                        </dl>
                      {/if}
                      <div class="detail-heading">
                        <div>
                          <span class="detail-kicker">
                            {pool.isChainGroup ? `${pool.chain} CHAIN · ${pool.poolCount} ${pool.poolCount === 1 ? 'POOL' : 'POOLS'} · DAILY HISTORY` : `${pool.asset} · DAILY HISTORY`}
                          </span>
                          {#if timedPeriods}<p class="period-bounds">TABLE · {tablePeriod.label} · {periodBounds(pool)}</p>{/if}
                          <h3>VOLUME + POOL-GENERATED LIQUIDITY FEES</h3>
                        </div>
                        <div class="range-copy">
                          <span>{displayDay(zoomWindow?.startDay || displayedPoints[0]?.day)} → {displayDay(zoomWindow?.endDay || displayedPoints.at(-1)?.day)}</span>
                          {#if zoomWindow}<b>CUSTOM ZOOM</b>{/if}
                        </div>
                      </div>

                      <RangeSummary rows={displayedPoints} window={zoomWindow} metrics={[
                        { field: 'volumeUsd', label: 'Volume', kind: 'flow', unit: 'usd' },
                        { field: 'feesUsd', label: 'Fees', kind: 'flow', unit: 'usd' }
                      ]} />
                      <div class="chart-controls" aria-label="Pool chart controls">
                        <div class="range-buttons">
                          {#each POOL_ANALYSIS_RANGES as range}
                            <button
                              class:active={!zoomWindow && rangeId === range.id}
                              aria-pressed={!zoomWindow && rangeId === range.id}
                              on:click={() => selectRange(range.id)}
                            >[{range.label}]</button>
                          {/each}
                        </div>
                        <div role="group" aria-label="Pool chart line metric">
                          <button class="line-metric-switch" role="switch"
                            aria-label="Cumulative fees instead of depth"
                            aria-checked={lineMetricId === 'cumulativeFees'}
                            on:click={() => selectLineMetric(lineMetricId === 'depth' ? 'cumulativeFees' : 'depth')}>
                            <span class:active={lineMetricId === 'depth'}>DEPTH</span>
                            <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
                            <span class:active={lineMetricId === 'cumulativeFees'}>CUMULATIVE FEES</span>
                          </button>
                        </div>
                        <div class="zoom-buttons" role="group" aria-label="Chart zoom controls">
                          <button class="reset" disabled={!zoomWindow} on:click={resetZoom}>[RESET ZOOM]</button>
                        </div>
                        <span class="zoom-hint">DRAG TO ZOOM · PINCH ON TOUCH · DOUBLE-CLICK TO RESET</span>
                      </div>

                      {#if seriesError}
                        <div class="chart-state error">
                          ERR · {seriesError}
                          <button on:click={() => loadSelectedSeries(pool.asset, rangeId, true)}>[R] RETRY</button>
                        </div>
                      {/if}
                      {#if seriesLoading && displayedPoints.length}<div class="history-sync">SYNCING EARLIER HISTORY…</div>{/if}

                      {#if rollingAverages.length}
                        <div class="rolling-note" role="status">
                          {#if rollingLoading}LOADING EARLIER HISTORY FOR ROLLING AVERAGES…
                          {:else if rollingError}
                            WRN · {rollingError} · Averages use available history only.
                            <button class="inline-action" on:click={() => loadRollingHistory(selectedAsset, selectedSeries, true)}>[R] RETRY</button>
                          {:else}ROLLING AVGS · 7D SOLID / 30D DASHED / 90D DOTTED · FULL UTC WINDOWS · PARTIAL DAYS NOT EXTRAPOLATED{/if}
                        </div>
                      {/if}
                      <div class="chart-frame">
                        <TimeSeriesChart points={displayedPoints}
                          options={{ lineMetric: lineMetricId, hidden, selectWithZoom: true }} historyPoints={rollingPoints}
                          onSelect={(day) => { if (chartGrain === 'day' && detailSwapAsset) selectDay(day, 'chart'); }} onGrainChange={(grain) => chartGrain = grain}
                          onRollingChange={(ids) => rollingAverages = ids} onHiddenChange={(ids) => hidden = ids} buildOption={buildPoolAnalysisOption}
                          {zoomWindow} onZoom={(window) => zoomWindow = window}
                          loading={seriesLoading} hasData={displayedPoints.length > 0}
                          height="490px" narrowHeight="460px"
                          loadingText={`LOADING ${pool.asset} DAILY HISTORY`} emptyText="NO DAILY HISTORY AVAILABLE"
                          ariaLabel={`${pool.asset} daily volume, daily pool-generated liquidity fees, and ${lineMetricId === 'depth' ? 'two-sided pool depth' : 'cumulative pool-generated liquidity fees'} in US dollars${rollingAverages.length ? ', with selected rolling averages' : ''}`} />
                      </div>

                      {#if pool.isChainGroup && pool.memberPools?.length > 1}
                        <div class="chain-members" aria-label={`${pool.chain} constituent pools`}>
                          <div class="chain-members-head">
                            <span>{pool.chain} POOLS ({pool.memberPools.length})</span>
                            <span>CLICK ANY ASSET TO INSPECT INDIVIDUAL POOL</span>
                          </div>
                          <div class="chain-members-grid">
                            {#each pool.memberPools as member (member.asset)}
                              <button type="button" class="chain-member-chip" on:click={() => inspectMemberPool(member.asset)}>
                                <img src={poolLogo(member.asset)} alt="" on:error={useFallbackLogo} />
                                <span class="member-name">
                                  <strong>{member.symbol}</strong>
                                  <small>DEPTH {formatPoolAnalysisUsd(member.depthUsd, { compact: true })}</small>
                                </span>
                                <span class="member-metrics">
                                  <span>VOL {formatPoolAnalysisUsd(member.periodVolumeUsd, { compact: true })}</span>
                                  <small>FEES {formatPoolAnalysisUsd(member.periodFeesUsd, { compact: true })} · {formatPoolAnalysisPercent(member.annualizedFeeRatePercent)}</small>
                                </span>
                              </button>
                            {/each}
                          </div>
                        </div>
                      {/if}

                      {#if detailSwapAsset}
                        <div class="swap-day-picker">
                          <span>Chart: UTC days</span>
                          <label for="pool-swap-day">Click a daily bar or choose a local day</label>
                          <input id="pool-swap-day" type="date" value={selectedDay} min={dayPicker.min} max={dayPicker.max}
                            on:change={(event) => selectDay(event.currentTarget.value)} />
                          <span>Top swaps by pool fees · {detailTimeZone}</span>
                        </div>
                        {#if selectedDay}{#key `${detailSwapAsset}:${selectedDay}:${detailTimeZone}`}
                          <DayDetail day={selectedDay} poolAsset={detailSwapAsset} timeZone={detailTimeZone} onClose={() => selectedDay = ''} />
                        {/key}{/if}
                      {/if}

                      {#if selectedSeries?.asset === pool.asset}
                        {#if lineMetricId === 'depth' && selectedSeries.coverage.depthMissingDays.length}
                          <div class="coverage-warning-line">WRN · {selectedSeries.coverage.depthMissingDays.length} UTC day(s) have no depth observation. Gaps are not interpolated.</div>
                        {/if}
                        {#each selectedSeries.warnings as warning}
                          <div class="coverage-warning-line">WRN · {warning}</div>
                        {/each}
                        <footer class="detail-foot">
                          <span>BLUE · DAILY VOLUME</span>
                          <span>AMBER · DAILY FEES</span>
                          <span>GREEN · {lineMetric.label}</span>
                          <span>FIRST INDEXED · {selectedSeries.coverage.firstIndexedDay || '—'}</span>
                          <span>GAPS · {selectedSeries.coverage.missingDays.length}</span>
                          <span>USD FEES USE HISTORICAL DAILY RUNE PRICE</span>
                          {#if lineMetricId === 'depth'}<span>DEPTH = TWO-SIDED UTC CLOSING POOL VALUE</span>{/if}
                        </footer>
                      {/if}
                    </section>
                  </td>
                </tr>
              {/if}
            {:else}
              <tr><td class="empty-row" colspan={layout.visible.length}>{groupBy === 'chain' ? 'NO CHAINS MATCH CURRENT FILTERS' : 'NO POOLS MATCH CURRENT FILTERS'}</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
      <footer class="table-foot">
        {#if groupBy === 'chain'}
          <span>{filteredPools.length} CHAINS ({statusPools.length} / {dashboard.pools.length} POOLS)</span>
        {:else}
          <span>{filteredPools.length} / {dashboard.pools.length} POOLS</span>
        {/if}
        <span>RUNE / USD · {formatPoolAnalysisUsd(dashboard.runePriceUsd)}</span>
        <span>{liveOverlayActive ? 'LIVE OVERLAY THROUGH' : bucketedPeriods ? 'SNAPSHOTS THROUGH' : `${tablePeriod.label} ${timedPeriods ? 'OLDEST CUTOFF' : 'THROUGH'}`} · {timedPeriods ? displayTimestamp(liveThroughTime) : dashboard.period?.through_day || '—'}</span>
        {#if liveOverlayActive && liveBaseCutoff}
          <span>BASE ANCHOR · {displayTimestamp(liveBaseCutoff)}</span>
        {/if}
        {#if depthAsOf}
          <span>DEPTH AS OF · {displayTimestamp(depthAsOf)}</span>
        {/if}
      </footer>
    {/if}
  </section>

  <footer class="method-line">
    <span>METHOD</span>
    <span>VOLUME = EXECUTED POOL LEGS</span>
    <span>VOLUME / DEPTH = PERIOD VOLUME / CURRENT TWO-SIDED DEPTH</span>
    <span>FEES = POOL-GENERATED LIQUIDITY FEES</span>
    <span>FEES / DEPTH = PERIOD FEES / CURRENT TWO-SIDED DEPTH</span>
    <span>EST APR = ANNUALIZED FEES / CURRENT TWO-SIDED DEPTH</span>
    <span>RATIOS USE RUNE AMOUNTS · USD TOTALS USE HISTORICAL PRICES</span>
    <span>SYSTEM-INCOME DISTRIBUTION OUT OF SCOPE</span>
    <span>GAPS ARE NOT INTERPOLATED</span>
    <span>TIMES · {localTimeZone()} · DAILY BUCKETS UTC</span>
  </footer>
</main>

<style>
  .swap-day-picker { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 16px; color: var(--term-text-3); font: 11px var(--term-font-mono); }
  .swap-day-picker input { color-scheme: dark; color: var(--term-text); background: var(--term-surface); border: 1px solid var(--term-border); border-radius: 0; padding: 7px 8px; font: inherit; }
  .swap-day-picker input:focus-visible { outline: 2px solid var(--term-accent); outline-offset: 2px; }
  :global(body) { background: var(--term-bg, #080808); }
  .pool-analysis { width: min(1600px, calc(100% - 40px)); margin: 0 auto; padding: 24px 0 56px; color: var(--term-text-body, #c8c8c8); }
  .terminal-header, .panel-heading, .table-controls, .period-picker, .period-control, .status-control, .detail-heading, .chart-controls, .range-buttons, .zoom-buttons, .table-foot, .detail-foot, .method-line { display: flex; align-items: center; }
  .terminal-header { justify-content: space-between; gap: 24px; padding: 24px 0 26px; border-bottom: 1px solid var(--term-border, #1a1a1a); }
  .eyebrow, h1, h2, h3, button, input, th, td, .header-telemetry, .status-pill, .freshness-meta, .section-index, .detail-kicker, .range-copy, .table-foot, .detail-foot, .method-line { font-family: var(--term-font-mono, 'JetBrains Mono', monospace); }
  .eyebrow { color: var(--term-accent, #00cc66); font-size: 11px; font-weight: 700; letter-spacing: .12em; }
  h1 { margin: 7px 0 0; color: var(--term-text, #e8e8e8); font-size: clamp(24px, 3vw, 32px); letter-spacing: .07em; }
  .terminal-header p { margin: 9px 0 0; color: var(--term-text-3, #666); font-size: 13px; }
  .header-telemetry { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; font-variant-numeric: tabular-nums; }
  .status-pills { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
  .status-pill { display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; border: 1px solid var(--term-border, #1a1a1a); border-radius: 999px; background: var(--term-surface, #0a0a0a); color: var(--term-text-muted, #c8c8c8); font-size: 10px; font-weight: 700; letter-spacing: .1em; white-space: nowrap; }
  .status-pill.live { border-color: var(--term-accent-edge, rgba(0, 204, 102, 0.4)); color: var(--term-accent, #00cc66); }
  .status-pill.warn, .status-pill.stale { border-color: rgba(212, 160, 23, 0.4); color: var(--term-amber, #d4a017); }
  .status-dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; }
  .status-pill.live .status-dot { box-shadow: 0 0 6px rgba(0, 204, 102, 0.4); animation: pulse-dot 2s infinite; }
  .status-pill.refreshing .status-dot { animation: pulse .9s steps(2) infinite; }
  .freshness-meta { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px 12px; color: var(--term-text-dim, #bcbcbc); font-size: 11px; letter-spacing: .04em; font-variant-numeric: tabular-nums; }
  @keyframes pulse { 50% { opacity: .25; } }
  @keyframes pulse-dot { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
  @media (prefers-reduced-motion: reduce) { .status-pill.live .status-dot, .status-pill.refreshing .status-dot { animation: none; } }
  .inline-action { padding: 0; border: 0; background: none; color: inherit; text-decoration: underline; cursor: pointer; }

  .table-panel { container-type: inline-size; margin-top: 18px; border: 1px solid var(--term-border, #1a1a1a); background: var(--term-surface, #0a0a0a); }
  .panel-heading { justify-content: space-between; gap: 24px; min-height: 66px; padding: 13px 16px 13px 18px; border-bottom: 1px solid var(--term-border, #1a1a1a); }
  .panel-heading > div:first-child { flex: 1 1 280px; min-width: 0; }
  .section-index { margin-right: 8px; color: var(--term-accent, #00cc66); font-size: 11px; }
  h2 { display: inline; margin: 0; color: var(--term-text, #e8e8e8); font-size: 12px; letter-spacing: .1em; }
  .panel-heading p { margin: 7px 0 0; color: var(--term-text-5, #444); font-size: 11px; }
  .table-controls { flex: 0 0 auto; flex-direction: column; align-items: flex-end; gap: 8px; }
  .controls-row { display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; gap: 8px 14px; }
  .period-picker, .search-control { gap: 7px; color: var(--term-text-5, #444); font: 11px var(--term-font-mono, 'JetBrains Mono', monospace); letter-spacing: .1em; }
  .search-control { display: flex; align-items: center; }
  .search-control input { width: 160px; min-height: 34px; padding: 7px 9px; border: 1px solid var(--term-border, #1a1a1a); border-radius: 0; outline: none; background: var(--term-surface-deep, #050505); color: var(--term-text-2, #888); font-size: 11px; text-transform: uppercase; }
  .search-control input:focus { border-color: rgba(0, 204, 102, .5); }
  .period-control, .status-control { gap: 3px; }
  .group-control { padding-right: 12px; border-right: 1px solid var(--term-border, #1a1a1a); }
  table.chain-mode { min-width: 820px; }
  .chain-members { margin-top: 14px; border: 1px solid var(--term-border-faint, #111); background: var(--term-surface, #0a0a0a); }
  .chain-members-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 12px; border-bottom: 1px solid var(--term-border-faint, #111); color: var(--term-text-5, #555); font: 10px var(--term-font-mono, 'JetBrains Mono', monospace); letter-spacing: .08em; }
  .chain-members-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 1px; background: var(--term-border-faint, #111); }
  .chain-member-chip { display: grid; grid-template-columns: 20px minmax(0, 1fr) auto; align-items: center; gap: 8px; padding: 8px 10px; border: 0; background: var(--term-surface, #0a0a0a); color: var(--term-text-2, #888); text-align: left; cursor: pointer; font-variant-numeric: tabular-nums; }
  .chain-member-chip:hover { background: var(--term-surface-hover, #0d0d0d); }
  .chain-member-chip:hover .member-name strong { color: var(--term-accent, #00cc66); }
  .chain-member-chip img { width: 18px; height: 18px; object-fit: contain; }
  .member-name, .member-metrics { min-width: 0; }
  .member-name strong, .member-name small, .member-metrics span, .member-metrics small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .member-name strong { color: var(--term-text, #e8e8e8); font-size: 11px; }
  .member-name small, .member-metrics small { margin-top: 2px; color: var(--term-text-5, #555); font-size: 10px; }
  .member-metrics { text-align: right; }
  .member-metrics span { color: var(--term-text-2, #bbb); font-size: 10px; }
  .period-control button, .status-control button, .range-buttons button, .zoom-buttons button { min-height: 34px; padding: 6px 8px; border: 1px solid transparent; background: transparent; color: var(--term-text-4, #555); font-size: 11px; cursor: pointer; }
  .period-control button:hover, .period-control button.active, .status-control button:hover, .status-control button.active, .range-buttons button:hover, .range-buttons button.active, .zoom-buttons button:hover:not(:disabled) { border-color: var(--term-border, #1a1a1a); color: var(--term-accent, #00cc66); }
  button:focus-visible, input:focus-visible { outline: 1px solid var(--term-accent, #00cc66); outline-offset: 2px; }
  button:disabled { opacity: .32; cursor: default; }
  .loading-state, .chart-state { min-height: 180px; display: grid; place-items: center; color: var(--term-info, #5588cc); font: 11px var(--term-font-mono, 'JetBrains Mono', monospace); letter-spacing: .08em; }
  .loading-state span { animation: pulse .9s steps(2) infinite; }

  .table-scroll { max-width: 100%; overflow-x: auto; scrollbar-color: var(--term-border-strong, #252525) var(--term-surface-deep, #050505); }
  table { width: 100%; min-width: 1000px; table-layout: fixed; border-collapse: collapse; }
  th { position: sticky; z-index: 3; padding: 0; border-right: 1px solid var(--term-border-faint, #111); border-bottom: 1px solid var(--term-border, #1a1a1a); background: var(--term-surface, #0a0a0a); color: var(--term-text-5, #444); font-size: 11px; white-space: nowrap; }
  .group-row th { top: 0; height: 27px; padding: 6px 12px; color: var(--term-text-6, #333); font-size: 10px; letter-spacing: .14em; text-align: center; }
  .column-row th { top: 27px; height: 39px; text-align: right; }
  .group-row th:first-child, .column-row th:first-child { position: sticky; left: 0; z-index: 5; width: 190px; text-align: left; }
  .sort-button, .static-head { display: flex; align-items: center; justify-content: flex-end; gap: 6px; width: 100%; min-height: 39px; box-sizing: border-box; padding: 8px 11px; overflow: hidden; border: 0; background: none; color: inherit; font-size: inherit; letter-spacing: .06em; white-space: nowrap; }
  .sort-button span, .static-head { overflow: hidden; text-overflow: ellipsis; }
  .column-row th:first-child .sort-button { justify-content: flex-start; padding-left: 14px; }
  .sort-button { cursor: pointer; }
  .sort-button:hover, .sort-button.active { color: var(--term-accent, #00cc66); }
  .sort-button i { min-width: 8px; color: var(--term-text-7, #222); font-style: normal; }
  .sort-button.active i { color: inherit; }
  td { height: 55px; padding: 9px 11px; border-right: 1px solid var(--term-border-faint, #111); border-bottom: 1px solid var(--term-border-faint, #111); color: var(--term-text-2, #888); font-size: 11px; text-align: right; white-space: nowrap; }
  .pool-row:hover, .pool-row.expanded { background: var(--term-surface-hover, #0d0d0d); }
  .pool-row.expanded td:first-child { box-shadow: inset 2px 0 0 var(--term-accent, #00cc66); }
  .pool-cell { position: sticky; left: 0; z-index: 2; width: 220px; padding: 0; background: inherit; text-align: left; }
  .pool-toggle { display: grid; grid-template-columns: 2ch 16px 25px minmax(0, 1fr) auto; align-items: center; gap: 7px; width: 100%; min-height: 54px; padding: 7px 11px; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
  .row-number { color: var(--term-text-3, #c8c8c8); font: 11px var(--term-font-mono, 'JetBrains Mono', monospace); font-variant-numeric: tabular-nums; text-align: right; }
  .pool-toggle:hover strong { color: var(--term-accent, #00cc66); }
  .pool-toggle img { width: 23px; height: 23px; object-fit: contain; }
  .chevron { color: var(--term-accent, #00cc66); }
  .pool-name { min-width: 0; }
  .pool-name strong, .pool-name small { display: block; overflow: hidden; text-overflow: ellipsis; }
  .pool-name strong { color: var(--term-text, #e8e8e8); font-size: 11px; }
  .pool-name small { margin-top: 3px; color: var(--term-text-6, #333); font: 10px var(--term-font-mono, 'JetBrains Mono', monospace); }
  .pool-toggle em { padding: 2px 4px; border: 1px solid rgba(212, 160, 23, .35); color: var(--term-amber, #d4a017); font: normal 9px var(--term-font-mono, 'JetBrains Mono', monospace); }
  .number { font-variant-numeric: tabular-nums; }
  .oracle-cell small, .balance-cell small, .coverage-warning small { display: block; }
  .oracle-cell small, .balance-cell small, .coverage-warning small { margin-top: 3px; color: var(--term-text-6, #333); font-size: 10px; }
  .oracle-cell small.positive { color: var(--term-accent, #00cc66); }
  .oracle-cell small.negative { color: var(--term-error, #dc3545); }
  .period-bounds { font-size: 11px; overflow-wrap: anywhere; }
  .coverage-warning { color: var(--term-amber, #d4a017); }
  .fee-value { display: block; }
  .coverage-warning .activity-status { color: var(--term-amber, #d4a017); font-size: 11px; line-height: 1.4; white-space: normal; }
  .empty-row { height: 100px; color: var(--term-text-5, #444); text-align: center; letter-spacing: .08em; }

  .detail-row > td { height: auto; padding: 0; background: var(--term-surface-deep, #050505); text-align: left; white-space: normal; }
  .detail-panel { position: sticky; left: 0; width: 100cqw; max-width: 100cqw; box-sizing: border-box; padding: 16px 18px 13px; }
  .rolling-note { padding: 4px 0 10px; color: var(--term-text-3); font: 11px var(--term-font-mono); line-height: 1.5; }
  .detail-heading { justify-content: space-between; gap: 20px; padding-bottom: 12px; border-bottom: 1px solid var(--term-border-faint, #111); }
  .detail-kicker { color: var(--term-accent, #00cc66); font-size: 10px; letter-spacing: .12em; }
  h3 { margin: 6px 0 0; color: var(--term-text, #e8e8e8); font-size: 12px; letter-spacing: .08em; }
  .range-copy { text-align: right; color: var(--term-text-4, #555); font-size: 10px; }
  .range-copy b { display: block; margin-top: 4px; color: var(--term-info, #5588cc); font-size: 10px; }
  .chart-controls { flex-wrap: wrap; gap: 6px 12px; min-height: 48px; }
  .range-buttons, .zoom-buttons { gap: 3px; }
  .line-metric-switch { display: inline-flex; align-items: center; gap: 8px; min-height: 34px; padding: 4px; border: 0; background: transparent; color: var(--term-text-3); font: 11px var(--term-font-mono); cursor: pointer; }
  .line-metric-switch .active { color: var(--term-accent); }
  .switch-track { position: relative; flex: 0 0 36px; height: 18px; box-sizing: border-box; border: 1px solid var(--term-accent-edge); border-radius: 2px; background: var(--term-accent-soft); }
  .switch-thumb { position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; background: var(--term-accent); transition: transform .15s ease; }
  .line-metric-switch[aria-checked="true"] .switch-thumb { transform: translateX(18px); }
  @media (prefers-reduced-motion: reduce) { .switch-thumb { transition: none; } }
  .zoom-buttons .reset { color: var(--term-info, #5588cc); }
  .zoom-hint { margin-left: auto; color: var(--term-text-6, #333); font: 10px var(--term-font-mono, 'JetBrains Mono', monospace); }
  .chart-state { min-height: 450px; border: 1px solid var(--term-border-faint, #111); }
  .chart-state.error { color: var(--term-error, #dc3545); }
  .chart-state button { margin-left: 9px; border: 0; background: none; color: inherit; cursor: pointer; }
  .history-sync { padding: 6px 9px; border-left: 2px solid var(--term-info, #5588cc); background: rgba(85, 136, 204, .06); color: var(--term-info, #5588cc); font: 10px var(--term-font-mono, 'JetBrains Mono', monospace); }
  .chart-frame { width: 100%; max-width: 100%; box-sizing: border-box; padding: 5px 4px 0; overflow: hidden; border: 1px solid var(--term-border-faint, #111); }
  .coverage-warning-line { margin-top: 7px; padding: 6px 8px; border-left: 2px solid var(--term-amber, #d4a017); color: var(--term-amber, #d4a017); font: 10px var(--term-font-mono, 'JetBrains Mono', monospace); }
  .detail-foot { flex-wrap: wrap; gap: 7px 18px; padding-top: 10px; color: var(--term-text-6, #333); font-size: 10px; letter-spacing: .05em; }
  .detail-foot span:nth-child(1) { color: var(--term-info, #5588cc); }
  .detail-foot span:nth-child(2) { color: var(--term-amber, #d4a017); }
  .detail-foot span:nth-child(3) { color: var(--term-accent, #00cc66); }
  .table-foot { flex-wrap: wrap; justify-content: space-between; gap: 8px 18px; min-height: 39px; padding: 7px 16px; border-top: 1px solid var(--term-border-faint, #111); color: var(--term-text-6, #333); font-size: 10px; letter-spacing: .06em; }
  .method-line { flex-wrap: wrap; gap: 10px 18px; margin-top: 13px; padding: 9px 0; border-top: 1px solid var(--term-border-faint, #111); color: var(--term-text-6, #333); font-size: 10px; }
  .method-line span:first-child { color: var(--term-accent, #00cc66); font-weight: 800; }

  /* Share one header across the compact rows. Supplemental fields open above the chart. */
  @container (max-width: 900px) {
    .panel-heading { gap: 12px; }
    .table-controls, .controls-row { width: 100%; }
    .controls-row { gap: 6px 12px; }
    .search-control { flex: 1 1 160px; min-width: 0; }
    .search-control input { flex: 1; min-width: 0; min-height: 40px; }
    .table-scroll { overflow: visible; }
    table, table.chain-mode { min-width: 0; }
    .group-row { display: none; }
    .column-row th { top: 0; }
    .column-row th:first-child { width: 26%; }
    .sort-button { min-height: 42px; padding: 5px 7px; gap: 3px; letter-spacing: 0; }
    .sort-button span { white-space: normal; }
    .sort-button:not(.active) i { display: none; }
    .pool-row td { position: static; height: 48px; padding: 5px 8px; font-size: 12px; }
    .pool-row .pool-cell { padding: 0; width: auto; }
    .pool-row .number { white-space: normal; overflow-wrap: anywhere; }
    .pool-toggle {
      grid-template-columns: 2ch 10px 22px minmax(0, 1fr);
      gap: 5px;
      min-height: 48px;
      padding: 5px 8px;
    }
    .pool-toggle img { width: 21px; height: 21px; }
    .pool-toggle em { grid-column: 1 / -1; justify-self: start; }
    .pool-name small { white-space: nowrap; }
    .detail-kicker { overflow-wrap: anywhere; }
    .pool-name strong { font-size: 12px; }
    .pool-metrics {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(118px, 1fr));
      gap: 12px;
      margin: 0 0 14px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--term-border);
    }
    .pool-metrics dt { color: var(--term-text-3); font-size: 10px; letter-spacing: .04em; }
    .pool-metrics dd { margin: 5px 0 0; font-size: 12px; overflow-wrap: anywhere; }
    .detail-panel { width: 100%; max-width: 100%; padding: 13px 10px; }
  }

  @container (max-width: 609px) {
    .row-number { display: none; }
    .column-row th:first-child { width: 29%; }
    .pool-toggle { grid-template-columns: 9px 18px minmax(0, 1fr); gap: 4px; padding: 5px; }
    .pool-toggle img { width: 18px; height: 18px; }
    .pool-row td.number, .sort-button { padding-inline: 4px; }
    .column-row th:first-child .sort-button { padding-left: 6px; }
    .sort-button { font-size: 10px; }
  }

  @container (max-width: 489px) {
    .column-row th:first-child { width: 33%; }
    .pool-row td.number { font-size: 11px; }
    .table-controls .controls-row { gap: 6px; }
  }

  @media (max-width: 1080px) {
    .panel-heading { align-items: flex-start; flex-direction: column; }
    .panel-heading > div:first-child { flex: 0 1 auto; }
    .table-controls { flex: 0 1 auto; align-items: flex-start; }
    .controls-row { justify-content: flex-start; }
  }
  @media (max-width: 900px) {
    .terminal-header { align-items: flex-start; flex-direction: column; }
    .header-telemetry { align-items: flex-start; }
    .status-pills, .freshness-meta { justify-content: flex-start; }
    .detail-panel { padding: 13px 10px; }
    .zoom-hint { width: 100%; margin-left: 0; }
  }
  @media (max-width: 640px) {
    .table-controls, .search-control { width: 100%; min-width: 0; }
    .search-control input { flex: 1; min-width: 0; min-height: 40px; font-size: 16px; }
    .pool-analysis { width: calc(100% - 24px); padding-top: 14px; }
    .terminal-header { padding-top: 15px; }
    .panel-heading { padding: 12px; }
    .group-control { padding-right: 0; border-right: 0; }
    .period-picker { flex-wrap: wrap; }
    .status-control, .period-control { flex: 1; }
    .status-control button, .period-control button { flex: 1; }
    .period-control button, .status-control button, .range-buttons button, .zoom-buttons button { min-height: 40px; }
    .detail-heading { align-items: flex-start; flex-direction: column; }
    .range-copy { text-align: left; }
  }
</style>
