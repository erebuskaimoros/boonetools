<script>
  import './styles/explorer-mobile.css';
  import { onDestroy, onMount } from 'svelte';
  import { init, use } from 'echarts/core';
  import { LineChart } from 'echarts/charts';
  import { GridComponent, MarkPointComponent, TooltipComponent } from 'echarts/components';
  import { CanvasRenderer } from 'echarts/renderers';
  import { fetchNetworkSnapshot } from './status/api.js';
  import { subscribeLiveStream } from './api/chain-stream.js';
  import { createVisiblePoll } from './utils/visible-poll.js';
  import { formatLocalTime } from './utils/datetime.js';
  import {
    BP_QUICK_FILTERS,
    BP_SCOPES,
    WALLET_SIZE_TIERS,
    buildBondProvidersModel,
    filterBondProviders,
    sortBondProviders
  } from './bond-providers/model.js';
  import {
    BOND_HISTORY_MODES,
    BOND_HISTORY_RANGES,
    buildBondHistoryOption,
    buildConcentrationCurveOption,
    normalizeBondHistoryPoints,
    sliceBondHistoryRange,
    summarizeBondHistoryWindow,
    summarizeTrailingBondingApr
  } from './bond-providers/charts.js';
  import TimeSeriesChart from './charts/TimeSeriesChart.svelte';
  import { fetchBondHistory, fetchLiveBondModuleRune } from './bond-providers/api.js';
  import {
    buildBondSources,
    buildConcentration,
    summarizeWalletSizes
  } from './bond-providers/breakdown.js';

  use([LineChart, GridComponent, MarkPointComponent, TooltipComponent, CanvasRenderer]);

  const PREFS_STORAGE_KEY = 'boonetools-bond-providers-prefs';
  const POLL_INTERVAL_MS = 60_000;
  const SSE_JITTER_MAX_MS = 1_500;
  const DEFAULT_PAGE_SIZE = 100;

  let snapshot = null;
  let loading = true;
  let refreshing = false;
  let error = '';
  let paused = false;
  let liveHeight = 0;
  let streamStatus = 'connecting';

  // Global view controls
  let scope = 'active';
  let excludeBrune = false;
  let currencyMode = 'rune';

  // Explorer state
  let explorerTab = 'providers';
  let quickFilter = 'all';
  let tierFilter = '';
  let viewportWidth;
  let searchTerm = '';
  let bpSortField = 'scopedBondRune';
  let bpSortDirection = 'desc';
  let visibleLimit = DEFAULT_PAGE_SIZE;
  let expandedBps = new Set();
  let copiedKey = '';
  let copiedTimer = null;

  let liveStream = null;
  let refreshPoll = null;
  let sseRefreshTimer = null;
  let requestSeq = 0;
  let destroyed = false;

  // Compact historical bond chart state (default Total Bond, 1Y)
  let bondHistoryRaw = [];
  let bondHistoryLoadedAll = false;
  let bondHistoryLoading = true;
  let bondHistoryError = '';
  let bondHistoryMode = 'total';
  let bondHistoryRange = '1y';
  let bondHistoryShowRune = true;
  let bondHistoryShowUsd = true;
  let bondHistoryCollapsed = false;
  let bondHistoryZoom = null;
  let bondHistoryChart = null;
  let liveBondModuleRune = null;
  let bondHistoryController = null;
  let bondHistorySeq = 0;

  function readStorage(key) {
    if (typeof window === 'undefined') return null;
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeStorage(key, value) {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Ignore restricted storage environments.
    }
  }

  function loadPrefs() {
    const raw = readStorage(PREFS_STORAGE_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.scope === 'active' || parsed?.scope === 'all') scope = parsed.scope;
      if (typeof parsed?.excludeBrune === 'boolean') excludeBrune = parsed.excludeBrune;
      if (parsed?.currencyMode === 'rune' || parsed?.currencyMode === 'usd') currencyMode = parsed.currencyMode;
      if (parsed?.bondHistoryMode === 'total' || parsed?.bondHistoryMode === 'active') bondHistoryMode = parsed.bondHistoryMode;
      if (typeof parsed?.bondHistoryCollapsed === 'boolean') bondHistoryCollapsed = parsed.bondHistoryCollapsed;
    } catch {
      // Ignore malformed prefs.
    }
  }
  loadPrefs();

  function savePrefs() {
    writeStorage(PREFS_STORAGE_KEY, JSON.stringify({ scope, excludeBrune, currencyMode, bondHistoryMode, bondHistoryCollapsed }));
  }

  /**
   * Reusable ECharts Svelte action with ResizeObserver and optional bar-click callback.
   */
  function echartsPlot(node, params) {
    let chart = null;
    let observer = null;
    let frame = 0;
    let currentOnClick = params?.onClick || null;

    try {
      chart = init(node, null, { renderer: 'canvas' });
      if (params?.option) chart.setOption(params.option, { notMerge: true });
      chart.on('click', (event) => {
        if (currentOnClick) currentOnClick(event);
      });
      chart.getZr().on('click', (zrEvent) => {
        if (!currentOnClick || zrEvent?.target) return;
        const point = [zrEvent.offsetX, zrEvent.offsetY];
        if (!chart.containPixel('grid', point)) return;
        const coord = chart.convertFromPixel({ seriesIndex: 0 }, point);
        const dataIndex = Array.isArray(coord) ? Math.round(coord[0]) : -1;
        if (dataIndex >= 0) currentOnClick({ dataIndex });
      });
      observer = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => chart?.resize());
      });
      observer.observe(node);
    } catch {
      chart = null;
    }

    return {
      update(next) {
        currentOnClick = next?.onClick || null;
        if (chart && next?.option) {
          try {
            chart.setOption(next.option, { notMerge: true });
          } catch {
            // Keep prior chart state if ECharts rejects transient option.
          }
        }
      },
      destroy() {
        observer?.disconnect();
        cancelAnimationFrame(frame);
        chart?.dispose();
        chart = null;
      }
    };
  }

  async function loadData({ silent = false, forceRefresh = false } = {}) {
    if (destroyed) return;
    const seq = ++requestSeq;
    if (!silent) loading = snapshot === null;
    refreshing = true;
    if (!silent) error = '';
    try {
      const data = await fetchNetworkSnapshot({ forceRefresh });
      if (destroyed || seq !== requestSeq) return;
      if (data) {
        snapshot = data;
        error = '';
      } else if (!snapshot) {
        error = 'Network snapshot response was empty';
      }
    } catch (err) {
      if (destroyed || seq !== requestSeq) return;
      if (!snapshot) error = err?.message || 'Failed to load THORChain bond provider data';
    } finally {
      if (!destroyed && seq === requestSeq) {
        loading = false;
        refreshing = false;
      }
    }
  }

  function scheduleSseRefresh() {
    if (destroyed || paused || sseRefreshTimer) return;
    const jitter = Math.floor(Math.random() * SSE_JITTER_MAX_MS);
    sseRefreshTimer = setTimeout(() => {
      sseRefreshTimer = null;
      if (!destroyed && !paused) loadData({ silent: true, forceRefresh: true });
    }, jitter);
  }

  function togglePause() {
    paused = !paused;
    if (!paused) loadData({ silent: true, forceRefresh: true });
  }

  function setScope(next) {
    scope = next;
    visibleLimit = DEFAULT_PAGE_SIZE;
    savePrefs();
  }

  function setExcludeBrune(next) {
    excludeBrune = next;
    savePrefs();
  }

  function setCurrency(next) {
    currencyMode = next;
    savePrefs();
  }

  function toggleExpandBp(address) {
    const next = new Set(expandedBps);
    if (next.has(address)) next.delete(address);
    else next.add(address);
    expandedBps = next;
  }

  function handleBpSort(field) {
    if (bpSortField === field) {
      bpSortDirection = bpSortDirection === 'desc' ? 'asc' : 'desc';
    } else {
      bpSortField = field;
      bpSortDirection = field === 'address' ? 'asc' : 'desc';
    }
  }

  function sortArrow(field, activeField, dir) {
    if (field !== activeField) return '';
    return dir === 'asc' ? ' ▲' : ' ▼';
  }

  function selectTier(id) {
    tierFilter = id;
    explorerTab = 'providers';
    visibleLimit = DEFAULT_PAGE_SIZE;
  }

  function barWidth(value, scale) {
    if (!(scale > 0) || !(value > 0)) return '0%';
    return `${Math.min(100, (value / scale) * 100).toFixed(1)}%`;
  }

  function barFraction(value, scale) {
    if (!(scale > 0) || !(value > 0)) return 0;
    return Math.min(1, value / scale).toFixed(4);
  }

  function formatSharePct(value) {
    if (!(value > 0)) return '0%';
    if (value < 0.1) return '<0.1%';
    return value < 1 ? `${value.toFixed(1)}%` : `${value.toFixed(0)}%`;
  }

  function cohortLabel(cohort) {
    if (cohort.max === Infinity) return `${cohort.min}+ providers`;
    if (cohort.min === cohort.max) return cohort.min === 1 ? '1 provider' : `${cohort.min} providers`;
    return `${cohort.min} – ${cohort.max} providers`;
  }

  function clearFilters() {
    searchTerm = '';
    quickFilter = 'all';
    tierFilter = '';
    visibleLimit = DEFAULT_PAGE_SIZE;
  }

  async function copyText(text, key) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      copiedKey = key;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => { copiedKey = ''; }, 1500);
    } catch {
      // Ignore unavailable clipboard.
    }
  }

  function handleKeydown(event) {
    const tag = event.target?.tagName?.toLowerCase();
    const inInput = tag === 'input' || tag === 'textarea' || event.target?.isContentEditable;
    if (event.key === 'Escape') {
      if (searchTerm || quickFilter !== 'all' || tierFilter) {
        clearFilters();
      } else if (bondHistoryZoom) {
        resetBondHistoryZoom();
      } else if (expandedBps.size > 0) {
        expandedBps = new Set();
      }
      return;
    }
    if (inInput || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'p' || event.key === 'P') {
      event.preventDefault();
      togglePause();
    } else if (event.key === 'r' || event.key === 'R') {
      event.preventDefault();
      loadData({ silent: false, forceRefresh: true });
    }
  }

  async function loadBondHistory(range = bondHistoryRange, { forceRefresh = false } = {}) {
    if (destroyed) return;
    if (!forceRefresh && bondHistoryRaw.length && (range !== 'all' || bondHistoryLoadedAll)) return;
    const seq = ++bondHistorySeq;
    bondHistoryController?.abort();
    bondHistoryController = new AbortController();
    if (!bondHistoryRaw.length) bondHistoryLoading = true;
    bondHistoryError = '';
    const fetchRange = range === 'all' ? 'all' : '1y';
    try {
      const data = await fetchBondHistory(fetchRange, {
        signal: bondHistoryController.signal,
        forceRefresh
      });
      if (destroyed || seq !== bondHistorySeq) return;
      if (Array.isArray(data?.points)) {
        bondHistoryRaw = data.points;
        if (fetchRange === 'all') bondHistoryLoadedAll = true;
        bondHistoryError = '';
      } else if (!bondHistoryRaw.length) {
        bondHistoryError = 'Bond history response was empty';
      }
    } catch (err) {
      if (destroyed || seq !== bondHistorySeq || err?.name === 'AbortError') return;
      if (!bondHistoryRaw.length) bondHistoryError = err?.message || 'Failed to load bond history';
    } finally {
      if (!destroyed && seq === bondHistorySeq) bondHistoryLoading = false;
    }
  }

  async function loadLiveBondModule({ forceRefresh = false } = {}) {
    try {
      const val = await fetchLiveBondModuleRune({ forceRefresh });
      if (!destroyed && Number.isFinite(val) && val > 0) {
        liveBondModuleRune = val;
      }
    } catch {
      // Fall back to the Financials 5m live bond-module observation.
    }
  }

  function selectBondHistoryMode(nextMode) {
    if (nextMode !== 'total' && nextMode !== 'active') return;
    bondHistoryMode = nextMode;
    bondHistoryZoom = null;
    savePrefs();
  }

  function selectBondHistoryRange(nextRange) {
    bondHistoryRange = nextRange;
    bondHistoryZoom = null;
    if (nextRange === 'all' && !bondHistoryLoadedAll) {
      void loadBondHistory('all');
    }
  }

  function resetBondHistoryZoom() {
    bondHistoryZoom = null;
    bondHistoryChart?.resetZoom();
  }

  function toggleBondHistorySeries(seriesId) {
    if (seriesId === 'rune') {
      if (bondHistoryShowRune && !bondHistoryShowUsd) return;
      bondHistoryShowRune = !bondHistoryShowRune;
    } else if (seriesId === 'usd') {
      if (bondHistoryShowUsd && !bondHistoryShowRune) return;
      bondHistoryShowUsd = !bondHistoryShowUsd;
    }
  }

  function toggleBondHistoryCollapsed() {
    bondHistoryCollapsed = !bondHistoryCollapsed;
    savePrefs();
  }

  function formatSignedPct(value) {
    if (value == null || !Number.isFinite(value)) return '';
    const sign = value >= 0 ? '+' : '';
    return `${sign}${value.toFixed(1)}%`;
  }

  function formatShortUtcDay(day) {
    if (!day) return '—';
    const ms = Date.parse(`${day}T00:00:00Z`);
    return Number.isFinite(ms)
      ? new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
      : day;
  }

  onMount(() => {
    loadData();
    void loadBondHistory(bondHistoryRange);
    void loadLiveBondModule();
    refreshPoll = createVisiblePoll(() => {
      if (!paused) {
        loadData({ silent: true, forceRefresh: true });
        void loadLiveBondModule({ forceRefresh: true });
      }
    }, { intervalMs: POLL_INTERVAL_MS, immediate: false });

    liveStream = subscribeLiveStream({
      onStateChange: (state) => {
        streamStatus = state?.status || 'closed';
      },
      onHead: (head) => {
        const nextHeight = Number(head?.height) || 0;
        if (nextHeight > liveHeight) liveHeight = nextHeight;
      },
      onModelReady: (evt) => {
        if (!evt?.model || evt.model === 'status-live' || evt.model === 'node-votes') {
          scheduleSseRefresh();
        }
      },
      onReset: () => scheduleSseRefresh()
    });
  });

  onDestroy(() => {
    destroyed = true;
    refreshPoll?.stop();
    liveStream?.close();
    bondHistoryController?.abort();
    if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
    if (copiedTimer) clearTimeout(copiedTimer);
  });

  // Formatting helpers
  function formatCompact(value, decimals = 2) {
    if (!Number.isFinite(value)) return '—';
    const abs = Math.abs(value);
    if (abs >= 1e9) return `${(value / 1e9).toFixed(decimals)}B`;
    if (abs >= 1e6) return `${(value / 1e6).toFixed(decimals)}M`;
    if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
    return value.toLocaleString('en-US', { maximumFractionDigits: 1 });
  }

  function formatCompactUsd(value) {
    if (!Number.isFinite(value)) return '—';
    const abs = Math.abs(value);
    const sign = value < 0 ? '-' : '';
    if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
    return `${sign}$${abs.toFixed(0)}`;
  }

  function formatWhole(value) {
    if (!Number.isFinite(value)) return '—';
    return Math.round(value).toLocaleString('en-US');
  }

  function formatPreciseRune(value) {
    if (!Number.isFinite(value)) return '—';
    return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatMoney(runeValue, usdValue, mode) {
    return mode === 'usd' ? formatCompactUsd(usdValue) : formatWhole(runeValue);
  }

  function formatMoneyCompact(runeValue, usdValue, mode) {
    return mode === 'usd' ? formatCompactUsd(usdValue) : `${formatCompact(runeValue)} RUNE`;
  }

  function formatAsOf(value) {
    if (!value) return '—';
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? formatLocalTime(ms) : '—';
  }

  function roleBadgeClass(tag) {
    if (tag === 'bRUNE' || tag === 'TREASURY') return 'tag info';
    if (tag === 'SOLO OP' || tag === 'OP + BP') return 'tag ok';
    if (tag === '100% FEE') return 'tag warn';
    if (tag === 'WHITE-LABEL') return 'tag amber';
    if (tag === 'WHALE') return 'tag bright';
    return 'tag dim';
  }

  $: model = snapshot
    ? buildBondProvidersModel(snapshot, { scope, excludeBrune, liveHeight })
    : null;

  $: liveActiveBondTotalRune = Array.isArray(snapshot?.nodes)
    ? snapshot.nodes
      .filter((n) => n?.status === 'Active')
      .reduce((sum, n) => sum + ((Number(n.total_bond) || 0) / 1e8), 0)
    : null;
  $: bondHistoryModeMeta = BOND_HISTORY_MODES.find((m) => m.id === bondHistoryMode) || BOND_HISTORY_MODES[0];
  $: liveBondForChart = bondHistoryMode === 'active'
    ? (liveActiveBondTotalRune > 0 ? liveActiveBondTotalRune : null)
    : (liveBondModuleRune > 0 ? liveBondModuleRune : null);
  $: normalizedBondHistory = normalizeBondHistoryPoints(bondHistoryRaw, {
    mode: bondHistoryMode,
    liveBondRune: liveBondForChart,
    liveRunePriceUsd: model?.runePriceUsd > 0 ? model.runePriceUsd : null,
    liveDay: model?.asOf ? String(model.asOf).slice(0, 10) : ''
  });
  $: bondHistorySlice = sliceBondHistoryRange(normalizedBondHistory, bondHistoryRange);
  $: trailingApr30d = summarizeTrailingBondingApr(bondHistoryRaw, 30);
  $: bondHistoryStats = bondHistoryZoom
    ? summarizeBondHistoryWindow(bondHistorySlice.points, bondHistoryZoom)
    : bondHistorySlice;
  $: bondHistoryHiddenSeries = [
    ...(!bondHistoryShowRune ? ['bondRune'] : []),
    ...(!bondHistoryShowUsd ? ['bondUsd'] : [])
  ];
  $: bondHistoryChartOptions = {
    mode: bondHistoryMode,
    metric: bondHistoryMode,
    showRune: bondHistoryShowRune,
    showUsd: bondHistoryShowUsd,
    hidden: bondHistoryHiddenSeries
  };

  $: scopeLabel = scope === 'all' ? 'All Bonded' : 'Active';
  $: activeTierObj = tierFilter ? WALLET_SIZE_TIERS.find((t) => t.id === tierFilter) : null;

  $: sources = model ? buildBondSources(model.providers) : null;
  $: sourceById = sources ? Object.fromEntries(sources.groups.map((g) => [g.id, g])) : {};
  $: concentration = model ? buildConcentration(model.providers, { excludeBrune }) : null;
  $: concentrationOption = concentration
    ? buildConcentrationCurveOption(concentration, { scopeLabel })
    : null;
  $: sizeSummary = model ? summarizeWalletSizes(model.walletSizeTiers) : null;
  $: sizeScale = sizeSummary ? Math.max(sizeSummary.maxAddressPct, sizeSummary.maxBondPct) : 0;
  $: feeRows = model ? model.feeEconomics.tiers.filter((t) => t.externalBondRune > 0) : [];
  $: feeScale = Math.max(0, ...feeRows.map((t) => t.externalSharePct));
  $: cohortScale = model ? Math.max(0, ...model.nodePoolCohorts.map((c) => c.nodeCount)) : 0;
  $: relianceRows = model
    ? model.fragilityThresholds
      .filter((row) => [25, 50, 90, 99].includes(row.thresholdPct))
      .sort((x, y) => x.thresholdPct - y.thresholdPct)
    : [];
  $: singleSpread = model ? model.diversification.find((row) => row.id === '1') : null;
  $: majorityRow = relianceRows.find((row) => row.thresholdPct === 50);
  $: coalitionRows = model
    ? [
      { id: 'third', label: 'a third', ...model.coalition.thresholds.oneThird },
      { id: 'half', label: 'half', ...model.coalition.thresholds.half },
      { id: 'two-thirds', label: 'two thirds', ...model.coalition.thresholds.twoThirds }
    ]
    : [];
  $: rewardParts = model
    ? [
      {
        id: 'fee',
        color: 'probable-operator',
        label: 'Operator fees',
        detail: 'Taken off the top of each node’s rewards',
        pct: model.rewardSplit.operatorFeeCutPct,
        rune: model.rewardSplit.operatorFeeCutRune,
        usd: model.rewardSplit.operatorFeeCutUsd
      },
      {
        id: 'own',
        color: 'operator',
        label: 'Operators’ own bond',
        detail: 'Earned by the bond operator addresses hold on their own nodes',
        pct: model.rewardSplit.operatorOwnProRataPct,
        rune: model.rewardSplit.operatorOwnProRataRune,
        usd: model.rewardSplit.operatorOwnProRataUsd
      },
      {
        id: 'net',
        color: 'provider',
        label: 'Everyone else, after fees',
        detail: 'Kept by all other bonded addresses, bRUNE and probable operator wallets included',
        pct: model.rewardSplit.externalNetPct,
        rune: model.rewardSplit.externalNetRune,
        usd: model.rewardSplit.externalNetUsd
      }
    ]
    : [];

  $: filteredBps = model
    ? sortBondProviders(
      filterBondProviders(model.providers, { quickFilter, tierId: tierFilter, search: searchTerm }),
      bpSortField,
      bpSortDirection
    )
    : [];

  $: displayedBps = filteredBps.slice(0, visibleLimit);

  $: filteredAutoPayouts = model
    ? (searchTerm.trim()
      ? model.autoPayoutSummary.records.filter((r) => {
        const q = searchTerm.trim().toLowerCase();
        return r.bondAddress.toLowerCase().includes(q)
          || (r.knownLabel || '').toLowerCase().includes(q)
          || r.nodeAddress.toLowerCase().includes(q)
          || r.payoutTarget.toLowerCase().includes(q)
          || r.targetType.includes(q);
      })
      : model.autoPayoutSummary.records)
    : [];
</script>

<svelte:window bind:innerWidth={viewportWidth} on:keydown={handleKeydown} />

<svelte:head>
  <title>Bond Providers - BOONE Tools</title>
  <meta
    name="description"
    content="Analyze THORChain bond provider concentration, operator bond floors, node-majority coalitions, fee economics, rujira-brune, and auto-payout adoption."
  />
</svelte:head>

<div class="bp-page explorer-page">
  <!-- Command-Line Header -->
  <header class="cmd-head">
    <div class="cmd-left">
      <span class="cmd-prompt">$</span>
      <span class="cmd-verb">bond-providers</span>
      <span class="cmd-args">--network thorchain --scope {scope} --source thornode-core</span>
    </div>
    <div class="cmd-right">
      {#if model?.currentHeight > 0}
        <span class="status-pill ok">
          <span class="status-dot ok" class:pulse={!paused && streamStatus === 'live'}></span>
          #{model.currentHeight.toLocaleString('en-US')}
        </span>
      {/if}
      <span class="status-pill" class:ok={!paused && streamStatus === 'live'} class:warn={paused || streamStatus !== 'live'}>
        <span class="status-dot" class:ok={!paused && streamStatus === 'live'} class:warn={paused || streamStatus !== 'live'}></span>
        {#if paused}PAUSED{:else if streamStatus === 'live'}LIVE{:else}POLLING{/if}
      </span>
      {#if model?.asOf}
        <span class="meta-asof">AS OF {formatAsOf(model.asOf)}</span>
      {/if}
      <button type="button" class="bracket-btn" on:click={togglePause} title="Pause/resume live updates (P)">
        <span class="b-char">[</span><span class="b-key">P</span><span class="b-char">]</span>
        {paused ? 'resume' : 'pause'}
      </button>
      <button
        type="button"
        class="bracket-btn"
        disabled={refreshing}
        on:click={() => loadData({ silent: false, forceRefresh: true })}
        title="Refresh snapshot (R)"
      >
        <span class="b-char">[</span><span class="b-key">R</span><span class="b-char">]</span>
        {refreshing ? 'sync…' : 'refresh'}
      </button>
    </div>
  </header>

  <!-- Title Row + Global Controls -->
  <div class="title-row">
    <div class="title-left">
      <h1 class="page-title">
        THORCHAIN <span class="accent">BOND PROVIDERS</span><span class="cursor">_</span>
      </h1>
      <p class="page-lede">Who supplies the bond that secures THORChain, and on what terms.</p>
      {#if model}
        <span class="ticker-chip">
          RUNE <strong class="amber">${model.runePriceUsd > 0 ? model.runePriceUsd.toFixed(4) : '—'}</strong>
        </span>
        <span class="ticker-chip" title="Gini coefficient of funded BP bond sizes (0 = uniform, 1 = single holder)">
          GINI <strong>{model.concentration.gini.toFixed(3)}</strong>
        </span>
        <span class="ticker-chip" title="Herfindahl-Hirschman Index (0–10,000) and effective equal-sized BPs (1 / Σs²)">
          HHI <strong>{model.concentration.hhi.toFixed(0)}</strong>
          <span class="sep">·</span>
          EFF N <strong>{model.concentration.effectiveN.toFixed(1)}</strong>
        </span>
        {#if model.summary.effectiveSecurityBondRune > 0}
          <span class="ticker-chip" title="Protocol effective security bond (bottom 2/3 of active validators)">
            EFF. BOND <strong class="accent">{formatCompact(model.summary.effectiveSecurityBondRune)}</strong>
          </span>
        {/if}
      {/if}
    </div>

    <div class="title-switches">
      <div class="seg-group" role="group" aria-label="Node scope">
        {#each BP_SCOPES as item}
          <button
            type="button"
            class="seg-btn"
            class:active={scope === item.id}
            aria-pressed={scope === item.id}
            on:click={() => setScope(item.id)}
          >
            {item.label}
          </button>
        {/each}
      </div>
      <div class="seg-group" role="group" aria-label="bRUNE liquid bonding toggle">
        <button
          type="button"
          class="seg-btn"
          class:active={!excludeBrune}
          aria-pressed={!excludeBrune}
          on:click={() => setExcludeBrune(false)}
          title="Include rujira-brune smart contract in concentration & coalition counts"
        >
          INCL. bRUNE
        </button>
        <button
          type="button"
          class="seg-btn"
          class:active={excludeBrune}
          aria-pressed={excludeBrune}
          on:click={() => setExcludeBrune(true)}
          title="Exclude rujira-brune smart contract (EOA wallets only)"
        >
          EXCL. bRUNE
        </button>
      </div>
      <div class="seg-group" role="group" aria-label="Display currency">
        <button
          type="button"
          class="seg-btn"
          class:active={currencyMode === 'rune'}
          aria-pressed={currencyMode === 'rune'}
          on:click={() => setCurrency('rune')}
        >
          RUNE
        </button>
        <button
          type="button"
          class="seg-btn"
          class:active={currencyMode === 'usd'}
          aria-pressed={currencyMode === 'usd'}
          on:click={() => setCurrency('usd')}
        >
          USD
        </button>
      </div>
    </div>
  </div>
  <div class="rule"></div>

  {#if error}
    <div class="alert err">
      <span class="alert-tag">ERR</span>
      <span class="alert-msg">{error}</span>
      <button type="button" class="bracket-btn" on:click={() => loadData({ forceRefresh: true })}>
        <span class="b-char">[</span><span class="b-key">R</span><span class="b-char">]</span> retry
      </button>
    </div>
  {/if}

  {#if loading && !model}
    <div class="loading-shell">
      <span class="marquee">▓░░░░</span>
      <span>LOADING THORCHAIN BOND PROVIDER SNAPSHOT…</span>
    </div>
  {:else if model}
    {#if model.stale}
      <div class="alert warn">
        <span class="alert-tag">WRN</span>
        <span class="alert-msg">Core snapshot flagged stale — displaying last authoritative validator bond state.</span>
      </div>
    {/if}

    <!-- 4-Up Flush Metric Grid -->
    <section class="metric-grid" aria-label="Bond provider executive summary">
      <div class="metric-cell">
        <div class="metric-head">
          <span class="metric-idx">01</span>
          <span class="metric-label">BOND PROVIDERS</span>
        </div>
        <div class="metric-value">
          {model.summary.uniqueFundedBpCount.toLocaleString('en-US')}
        </div>
        <div class="metric-sub">
          Mean {formatCompact(model.summary.meanBondPerBp)}
          <span class="sep">·</span>
          Median {formatCompact(model.summary.medianBondPerBp)} RUNE
        </div>
      </div>

      <div class="metric-cell">
        <div class="metric-head">
          <span class="metric-idx">02</span>
          <span class="metric-label">{scope === 'all' ? 'TOTAL' : 'ACTIVE'} RUNE BONDED</span>
        </div>
        <div class="metric-value">
          <span class="accent">{formatMoneyCompact(model.summary.totalBondRune, model.summary.totalBondUsd, currencyMode)}</span>
        </div>
        <div class="metric-sub">
          {#if currencyMode === 'usd'}
            {formatCompact(model.summary.totalBondRune)} RUNE
          {:else}
            {formatCompactUsd(model.summary.totalBondUsd)} USD
          {/if}
        </div>
      </div>

      <div
        class="metric-cell"
        title={trailingApr30d.days > 0
          ? `Trailing ${trailingApr30d.days} completed UTC days mean daily bonding APR (${trailingApr30d.startDay} → ${trailingApr30d.endDay}; daily range ${trailingApr30d.minAprPct.toFixed(1)}%–${trailingApr30d.maxAprPct.toFixed(1)}%).`
          : 'Trailing 30 completed UTC days mean daily bonding APR from Financials.'}
      >
        <div class="metric-head">
          <span class="metric-idx">03</span>
          <span class="metric-label">LAST 30D APR</span>
        </div>
        <div class="metric-value">
          <span class="amber">
            {#if trailingApr30d.meanAprPct !== null}
              {trailingApr30d.meanAprPct.toFixed(1)}%
            {:else if bondHistoryLoading}
              …
            {:else}
              —
            {/if}
          </span>
        </div>
        <div class="metric-sub">
          {#if trailingApr30d.days > 0}
            {trailingApr30d.days}d avg
            {#if trailingApr30d.earningsRune}
              <span class="sep">·</span>
              {formatMoneyCompact(trailingApr30d.earningsRune, trailingApr30d.earningsUsd, currencyMode)} paid
            {/if}
          {:else if bondHistoryLoading}
            Loading 30d history…
          {:else}
            Bonding APR unavailable
          {/if}
        </div>
      </div>

      <div class="metric-cell">
        <div class="metric-head">
          <span class="metric-idx">04</span>
          <span class="metric-label">{scope === 'all' ? 'BONDED' : 'ACTIVE'} NODES / OPS</span>
        </div>
        <div class="metric-value">
          {model.summary.nodeCount.toLocaleString('en-US')}<span class="metric-slash">/</span>{model.operatorSummary.uniqueCount.toLocaleString('en-US')}<span class="metric-unit">OPS</span>
        </div>
        <div class="metric-sub">
          Med {model.summary.medianBpsPerNode.toFixed(0)} BPs/node (max {model.summary.maxBpsOnNode})
          <span class="sep">·</span>
          {model.operatorSummary.multiNodeOpCount} multi-node
        </div>
      </div>
    </section>

    <!-- Compact Bond Over Time Chart (Total / Active, RUNE + USD, default Total 1Y) -->
    <section
      class="block bond-history-block"
      class:collapsed={bondHistoryCollapsed}
      aria-label="Bond over time in RUNE and USD"
    >
      <div class="bond-history-head">
        <div class="bond-history-title-wrap">
          <h2 class="bond-history-title">
            <button
              type="button"
              class="bond-history-toggle"
              aria-expanded={!bondHistoryCollapsed}
              aria-controls="bond-history-body"
              on:click={toggleBondHistoryCollapsed}
              title={bondHistoryCollapsed ? 'Expand bond history chart' : 'Collapse bond history chart'}
            >
              <span class="marker">▌</span>
              <span class="bh-caret" aria-hidden="true">{bondHistoryCollapsed ? '▸' : '▾'}</span>
              <span>{bondHistoryModeMeta.title}</span>
            </button>
          </h2>
          {#if bondHistoryStats.observedDays > 0}
            <div class="bond-history-stats">
              <span class="bh-stat rune">
                <strong>{formatCompact(bondHistoryStats.lastRune)} ᚱ</strong>
                {#if bondHistoryStats.deltaRunePct != null}
                  <small class:pos={bondHistoryStats.deltaRunePct >= 0} class:neg={bondHistoryStats.deltaRunePct < 0}>
                    {formatSignedPct(bondHistoryStats.deltaRunePct)}
                  </small>
                {/if}
              </span>
              <span class="sep">·</span>
              <span class="bh-stat usd">
                <strong>{formatCompactUsd(bondHistoryStats.lastUsd)}</strong>
                {#if bondHistoryStats.deltaUsdPct != null}
                  <small class:pos={bondHistoryStats.deltaUsdPct >= 0} class:neg={bondHistoryStats.deltaUsdPct < 0}>
                    {formatSignedPct(bondHistoryStats.deltaUsdPct)}
                  </small>
                {/if}
              </span>
              <span class="bh-span">
                {formatShortUtcDay(bondHistoryStats.startDay)} → {formatShortUtcDay(bondHistoryStats.endDay)} ({bondHistoryStats.observedDays}d)
              </span>
              {#if bondHistoryZoom}
                <span class="bh-zoom-pill">ZOOMED</span>
              {/if}
            </div>
          {/if}
        </div>
        {#if !bondHistoryCollapsed}
          <div class="bond-history-controls">
            <div class="bh-mode-group" role="group" aria-label="Bond history basis">
              {#each BOND_HISTORY_MODES as m}
                <button
                  type="button"
                  class="bh-mode-btn"
                  class:active={bondHistoryMode === m.id}
                  aria-pressed={bondHistoryMode === m.id}
                  on:click={() => selectBondHistoryMode(m.id)}
                  title={m.tooltip}
                >{m.label}</button>
              {/each}
            </div>
            <div class="bh-legend" role="group" aria-label="Toggle bond chart series">
              <button
                type="button"
                class="bh-series-btn rune"
                class:off={!bondHistoryShowRune}
                aria-pressed={bondHistoryShowRune}
                on:click={() => toggleBondHistorySeries('rune')}
                title="Toggle RUNE line"
              >
                <span class="bh-swatch rune"></span>RUNE
              </button>
              <button
                type="button"
                class="bh-series-btn usd"
                class:off={!bondHistoryShowUsd}
                aria-pressed={bondHistoryShowUsd}
                on:click={() => toggleBondHistorySeries('usd')}
                title="Toggle USD line"
              >
                <span class="bh-swatch usd"></span>USD
              </button>
            </div>
            <div class="bh-ranges" role="group" aria-label="Bond history range">
              {#each BOND_HISTORY_RANGES as r}
                <button
                  type="button"
                  class="bh-range-btn"
                  class:active={!bondHistoryZoom && bondHistoryRange === r.id}
                  aria-pressed={!bondHistoryZoom && bondHistoryRange === r.id}
                  on:click={() => selectBondHistoryRange(r.id)}
                >[{r.label}]</button>
              {/each}
            </div>
            <div class="bh-zoom-controls" role="group" aria-label="Bond history zoom controls">
              <button
                type="button"
                class="bh-zoom-btn"
                aria-label="Zoom in"
                title="Zoom in"
                disabled={bondHistorySlice.points.length < 2}
                on:click={() => bondHistoryChart?.zoomBy(0.65)}
              >[+]</button>
              <button
                type="button"
                class="bh-zoom-btn"
                aria-label="Zoom out"
                title="Zoom out"
                disabled={!bondHistoryZoom}
                on:click={() => bondHistoryChart?.zoomBy(1.5)}
              >[−]</button>
              <button
                type="button"
                class="bh-zoom-btn reset"
                class:active={Boolean(bondHistoryZoom)}
                disabled={!bondHistoryZoom}
                on:click={resetBondHistoryZoom}
              >[RESET ZOOM]</button>
            </div>
          </div>
        {/if}
      </div>

      {#if !bondHistoryCollapsed}
        <div id="bond-history-body">
          {#if bondHistoryError && !bondHistorySlice.points.length}
            <div class="bond-history-state err">
              <span>ERR · {bondHistoryError}</span>
              <button type="button" class="bracket-btn" on:click={() => loadBondHistory(bondHistoryRange, { forceRefresh: true })}>
                <span class="b-char">[</span><span class="b-key">R</span><span class="b-char">]</span> retry
              </button>
            </div>
          {:else if bondHistoryLoading && !bondHistorySlice.points.length}
            <div class="bond-history-state" aria-live="polite">▓░░░░ LOADING BOND HISTORY…</div>
          {:else if bondHistorySlice.points.length}
            <TimeSeriesChart
              bind:this={bondHistoryChart}
              points={bondHistorySlice.points}
              options={bondHistoryChartOptions}
              buildOption={buildBondHistoryOption}
              zoomWindow={bondHistoryZoom}
              onZoom={(window) => { bondHistoryZoom = window; }}
              loading={bondHistoryLoading}
              hasData={bondHistorySlice.points.length > 0}
              tools={false}
              height="205px"
              narrowHeight="170px"
              ariaLabel={`Daily THORChain ${bondHistoryMode === 'active' ? 'active' : 'total'} bond in RUNE and US dollars from ${bondHistoryStats.startDay} to ${bondHistoryStats.endDay}. Drag horizontally to zoom; double-click to reset.`}
            />
            <div class="bh-zoom-hint">
              {bondHistoryZoom
                ? 'ZOOM ACTIVE · DRAG AGAIN OR DOUBLE-CLICK TO RESET'
                : 'DRAG TO ZOOM · PINCH ON TOUCH · DOUBLE-CLICK TO RESET'}
            </div>
          {:else}
            <div class="bond-history-state">NO BOND HISTORY OBSERVATIONS AVAILABLE</div>
          {/if}
        </div>
      {/if}
    </section>

    <!-- Main Multi-Tab Explorer Block -->
    <section class="block explorer-block" aria-label="Bond providers, charts, and analytics explorer">
      <div class="toolbar-top">
        <div class="tab-strip" role="tablist" aria-label="Explorer views">
          <button
            type="button"
            role="tab"
            aria-selected={explorerTab === 'providers'}
            class="tab-btn"
            class:active={explorerTab === 'providers'}
            on:click={() => { explorerTab = 'providers'; }}
          >
            BOND PROVIDERS <span class="tab-count">{model.providers.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={explorerTab === 'charts'}
            class="tab-btn"
            class:active={explorerTab === 'charts'}
            on:click={() => { explorerTab = 'charts'; }}
          >
            BREAKDOWN
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={explorerTab === 'breakdown'}
            class="tab-btn"
            class:active={explorerTab === 'breakdown'}
            on:click={() => { explorerTab = 'breakdown'; }}
          >
            DATA TABLES
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={explorerTab === 'autopayouts'}
            class="tab-btn"
            class:active={explorerTab === 'autopayouts'}
            on:click={() => { explorerTab = 'autopayouts'; }}
          >
            AUTO-PAYOUTS <span class="tab-count">{model.autoPayoutSummary.positionCount}</span>
          </button>
        </div>

        {#if explorerTab === 'providers' || explorerTab === 'autopayouts'}
          <div class="search-wrap">
            <span class="search-prefix">/</span>
            <input
              type="search"
              bind:value={searchTerm}
              placeholder={viewportWidth <= 700
                ? (explorerTab === 'autopayouts' ? 'Filter payouts…' : 'Find a provider…')
                : (explorerTab === 'autopayouts'
                    ? 'Filter BP, node, or THORName target…'
                    : 'Search BP address, node, operator, THORName, role…')}
              aria-label="Filter table"
            />
            {#if searchTerm || quickFilter !== 'all' || tierFilter}
              <button type="button" class="clear-btn" on:click={clearFilters} title="Clear filters (Esc)">×</button>
            {/if}
          </div>
        {/if}
      </div>

      <!-- TAB 1: BOND PROVIDERS DIRECTORY -->
      {#if explorerTab === 'providers'}
        <div class="toolbar-filters">
          <div class="filter-pills">
            {#each BP_QUICK_FILTERS as f}
              <button
                type="button"
                class="filter-pill"
                class:active={quickFilter === f.id}
                on:click={() => { quickFilter = f.id; visibleLimit = DEFAULT_PAGE_SIZE; }}
              >
                {f.label}
              </button>
            {/each}
            {#if activeTierObj}
              <button type="button" class="filter-pill active tier-active" on:click={() => { tierFilter = ''; }}>
                TIER {activeTierObj.label} ×
              </button>
            {/if}
          </div>
          <span class="row-counter">
            {displayedBps.length} / {filteredBps.length} MATCHED ({model.providers.length} TOTAL)
          </span>
        </div>

        <div class="table-scroll">
          <table class="term-table">
            <thead>
              <tr>
                <th class="col-num">#</th>
                <th class="sortable" on:click={() => handleBpSort('address')}>
                  BP ADDRESS{sortArrow('address', bpSortField, bpSortDirection)}
                </th>
                <th>ROLE</th>
                <th class="num sortable" on:click={() => handleBpSort('scopedBondRune')}>
                  {scope === 'all' ? 'TOTAL' : 'ACTIVE'} BOND ({currencyMode.toUpperCase()}){sortArrow('scopedBondRune', bpSortField, bpSortDirection)}
                </th>
                <th class="num">% SHARE</th>
                <th class="num sortable" on:click={() => handleBpSort('standbyOtherBondRune')}>
                  STANDBY{sortArrow('standbyOtherBondRune', bpSortField, bpSortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleBpSort('scopedNodeCount')}>
                  NODES{sortArrow('scopedNodeCount', bpSortField, bpSortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleBpSort('uniqueOperatorCount')}>
                  OPS{sortArrow('uniqueOperatorCount', bpSortField, bpSortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleBpSort('wAvgFeePct')}>
                  W-AVG FEE{sortArrow('wAvgFeePct', bpSortField, bpSortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleBpSort('estChurnAwardRune')}>
                  EST. AWARD{sortArrow('estChurnAwardRune', bpSortField, bpSortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleBpSort('autoPayoutBondRune')}>
                  AUTO-PAYOUT{sortArrow('autoPayoutBondRune', bpSortField, bpSortDirection)}
                </th>
              </tr>
            </thead>
            <tbody>
              {#if displayedBps.length === 0}
                <tr>
                  <td colspan="11" class="empty-row">No bond providers match the current filter criteria.</td>
                </tr>
              {:else}
                {#each displayedBps as bp (bp.address)}
                  {@const isExpanded = expandedBps.has(bp.address)}
                  <tr
                    class="bp-row"
                    class:expanded={isExpanded}
                    class:is-brune={bp.isBrune}
                    on:click={() => toggleExpandBp(bp.address)}
                  >
                    <td class="col-num dim">{bp.rank}</td>
                    <td class="col-addr">
                      <span class="chev">{isExpanded ? '▾' : '▸'}</span>
                      <a
                        class="addr-link"
                        href="https://thorchain.net/address/{bp.address}"
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Open {bp.address} on thorchain.net"
                        on:click|stopPropagation
                      >
                        <span class="bp-address">{bp.midAddr}</span>
                        <span class="bp-suffix">.{bp.address.slice(-4)}</span>
                      </a>
                      <button
                        type="button"
                        class="copy-mini"
                        title="Copy full address"
                        on:click|stopPropagation={() => copyText(bp.address, `bp:${bp.address}`)}
                      >
                        {copiedKey === `bp:${bp.address}` ? '✓' : '⧉'}
                      </button>
                    </td>
                    <td class="col-role">
                      {#if bp.roleTag}
                        <span class={roleBadgeClass(bp.roleTag)} title={bp.roleLabel}>{bp.roleTag}</span>
                      {:else if bp.soloMajorityNodeCount === 0}
                        <span class="dim">—</span>
                      {/if}
                      {#if bp.soloMajorityNodeCount > 0}
                        <span class="mini-pill" title="Controls ≥50% of bond on {bp.soloMajorityNodeCount} node(s)">
                          {bp.soloMajorityNodeCount}× ≥50%
                        </span>
                      {/if}
                    </td>
                    <td class="num white-col" title="{formatPreciseRune(bp.scopedBondRune)} RUNE ({formatCompactUsd(bp.scopedBondUsd)})">
                      {formatMoney(bp.scopedBondRune, bp.scopedBondUsd, currencyMode)}
                    </td>
                    <td class="num">{bp.sharePct.toFixed(2)}%</td>
                    <td class="num dim">
                      {bp.standbyOtherBondRune > 0 ? formatWhole(bp.standbyOtherBondRune) : '—'}
                    </td>
                    <td class="num">
                      {bp.scopedNodeCount}
                      {#if bp.whitelistedZeroScoped > 0}
                        <span class="dim">+{bp.whitelistedZeroScoped}</span>
                      {/if}
                    </td>
                    <td class="num" class:dim={bp.uniqueOperatorCount === 1} class:accent={bp.uniqueOperatorCount >= 3}>
                      {bp.uniqueOperatorCount}
                    </td>
                    <td class="num" class:amber={bp.wAvgFeePct >= 20} class:warn={bp.wAvgFeePct >= 99}>
                      {bp.wAvgFeePct.toFixed(2)}%
                    </td>
                    <td class="num" title="{formatPreciseRune(bp.estChurnAwardRune)} RUNE ({formatCompactUsd(bp.estChurnAwardUsd)})">
                      {bp.estChurnAwardRune > 0 ? formatMoney(bp.estChurnAwardRune, bp.estChurnAwardUsd, currencyMode) : '—'}
                    </td>
                    <td class="num">
                      {#if bp.hasAutoPayout}
                        <span class="tag ok" title="{bp.autoPayoutPositions} position(s) configured ({formatWhole(bp.autoPayoutBondRune)} RUNE)">
                          YES ({bp.autoPayoutPositions})
                        </span>
                      {:else}
                        <span class="dim">—</span>
                      {/if}
                    </td>
                  </tr>

                  {#if isExpanded}
                    <tr class="detail-row">
                      <td colspan="11" class="detail-cell">
                        <div class="drawer-shell">
                          <div class="drawer-header">
                            <div class="drawer-title">
                              <span class="marker">▌</span>
                              <strong>BP INSPECTOR · {#if bp.knownLabel}{bp.knownLabel} ({bp.midAddr}){:else}{bp.midAddr}{/if}</strong>
                              <span class={roleBadgeClass(bp.roleTag)}>{bp.roleLabel.toUpperCase()}</span>
                            </div>
                            <div class="drawer-links">
                              <a class="bracket-link" href="/thorfolio?addresses={encodeURIComponent(bp.address)}">
                                [T] thorfolio
                              </a>
                              <a class="bracket-link" href="https://thorchain.net/address/{bp.address}" target="_blank" rel="noopener noreferrer">
                                [↗] thorchain.net
                              </a>
                              <a class="bracket-link" href="https://runescan.io/address/{bp.address}" target="_blank" rel="noopener noreferrer">
                                [↗] runescan
                              </a>
                              <button type="button" class="bracket-btn" on:click={() => toggleExpandBp(bp.address)}>
                                <span class="b-char">[</span><span class="b-key">×</span><span class="b-char">]</span> close
                              </button>
                            </div>
                          </div>

                          <div class="drawer-kpis">
                            <div>
                              <span>FULL ADDRESS</span>
                              <strong class="mono-full">{bp.address}</strong>
                            </div>
                            <div>
                              <span>{scope === 'all' ? 'TOTAL' : 'ACTIVE'} BOND</span>
                              <strong class="accent">{formatPreciseRune(bp.scopedBondRune)} RUNE ({formatCompactUsd(bp.scopedBondUsd)})</strong>
                            </div>
                            <div>
                              <span>EST. CHURN AWARD (NET)</span>
                              <strong class="amber">{formatPreciseRune(bp.estChurnAwardRune)} RUNE ({formatCompactUsd(bp.estChurnAwardUsd)})</strong>
                            </div>
                            <div>
                              <span>COMMERCIAL W-AVG FEE</span>
                              <strong>{bp.commercialWAvgFeePct !== null ? `${bp.commercialWAvgFeePct.toFixed(2)}%` : 'N/A'}</strong>
                            </div>
                          </div>

                          <div class="sub-table-wrap">
                            <table class="sub-table">
                              <thead>
                                <tr>
                                  <th>NODE</th>
                                  <th>STATUS</th>
                                  <th>OPERATOR</th>
                                  <th class="num">BP BOND (RUNE)</th>
                                  <th class="num">% OF NODE</th>
                                  <th class="num">NODE FEE</th>
                                  <th class="num">EST. NET AWARD</th>
                                  <th class="num">AUTO-PAYOUT</th>
                                </tr>
                              </thead>
                              <tbody>
                                {#each bp.positions as pos}
                                  <tr>
                                    <td>
                                      <a class="addr-link" href="https://thorchain.net/node/{pos.nodeAddress}" target="_blank" rel="noopener noreferrer">
                                        .{pos.shortNode}
                                      </a>
                                      {#if pos.isOwnOperator}<span class="tag ok">OWN OP</span>{/if}
                                    </td>
                                    <td>
                                      <span class="tag" class:ok={pos.isActiveNode} class:dim={!pos.isActiveNode}>
                                        {pos.nodeStatus.toUpperCase()}
                                      </span>
                                    </td>
                                    <td>
                                      <a class="addr-link dim" href="https://thorchain.net/address/{pos.operatorAddress}" target="_blank" rel="noopener noreferrer">
                                        .{pos.shortOperator}
                                      </a>
                                    </td>
                                    <td class="num white-col">{formatPreciseRune(pos.bondRune)}</td>
                                    <td class="num" class:amber={pos.nodeSharePct >= 50}>{pos.nodeSharePct.toFixed(2)}%</td>
                                    <td class="num">{pos.feePct.toFixed(2)}%</td>
                                    <td class="num">{pos.proRataAwardRune > 0 ? formatPreciseRune(pos.proRataAwardRune) : '—'}</td>
                                    <td class="num">
                                      {#if pos.hasAutoPayout}
                                        <span class="accent">{pos.payoutPct.toFixed(0)}%</span>
                                        <span class="dim">→ {pos.targetType === 'self' ? 'self' : pos.payoutTarget}</span>
                                      {:else}
                                        <span class="dim">compound</span>
                                      {/if}
                                    </td>
                                  </tr>
                                {/each}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      </td>
                    </tr>
                  {/if}
                {/each}
              {/if}
            </tbody>
          </table>
        </div>

        {#if filteredBps.length > displayedBps.length}
          <div class="load-more-bar">
            <button type="button" class="bracket-btn" on:click={() => { visibleLimit += 100; }}>
              <span class="b-char">[</span><span class="b-key">+</span><span class="b-char">]</span> show 100 more ({filteredBps.length - displayedBps.length} remaining)
            </button>
            <button type="button" class="bracket-btn" on:click={() => { visibleLimit = filteredBps.length; }}>
              <span class="b-char">[</span><span class="b-key">*</span><span class="b-char">]</span> show all {filteredBps.length}
            </button>
          </div>
        {/if}

      <!-- TAB: BREAKDOWN -->
      {:else if explorerTab === 'charts'}
        <div class="bd">
          <p class="bd-intro">
            Bond is the RUNE locked up to secure THORChain. <strong>Node operators</strong> run the nodes;
            <strong>bond providers</strong> lend their RUNE to a node and share its rewards, minus the operator's fee.
            This page covers the <strong>{model.summary.uniqueFundedBpCount.toLocaleString('en-US')} addresses</strong>
            bonding <strong>{formatMoneyCompact(model.summary.totalBondRune, model.summary.totalBondUsd, currencyMode)}</strong>
            to <strong>{model.summary.nodeCount} {scope === 'all' ? 'bonded' : 'active'} nodes</strong>.
          </p>

          <!-- 1. Who owns the bond -->
          <section class="bd-card" aria-labelledby="bd-sources">
            <header class="bd-head">
              <h2 id="bd-sources"><span class="marker">▌</span> WHO OWNS THE BOND</h2>
              <span class="bd-scope">SHARE OF {scopeLabel.toUpperCase()} BOND</span>
            </header>
            <p class="bd-lede">
              Independent providers supply <strong>{sourceById.provider.sharePct.toFixed(0)}%</strong> of the bond.
              Operators hold <strong>{sourceById.operator.sharePct.toFixed(0)}%</strong> in their own name, and
              about <strong>{(sourceById.operator.sharePct + sourceById['probable-operator'].sharePct).toFixed(0)}%</strong>
              once their probable second wallets are counted.
            </p>
            <div
              class="seg-bar tall"
              role="img"
              aria-label={sources.groups.map((g) => `${g.label} ${g.sharePct.toFixed(1)}%`).join(', ')}
            >
              {#each sources.groups.filter((g) => g.bondRune > 0) as g (g.id)}
                <span
                  class="seg seg-{g.id}"
                  style="flex-grow: {g.sharePct.toFixed(3)}"
                  title="{g.label}: {g.sharePct.toFixed(1)}% · {formatCompact(g.bondRune)} RUNE"
                >
                  {#if g.sharePct >= 6}{g.sharePct.toFixed(0)}%{/if}
                </span>
              {/each}
            </div>
            <ul class="source-list">
              {#each sources.groups as g (g.id)}
                <li>
                  <i class="swatch seg-{g.id}" aria-hidden="true"></i>
                  <div class="source-text">
                    <span class="source-name">{g.label}</span>
                    <span class="source-detail">{g.detail}</span>
                  </div>
                  <span class="source-num">
                    <strong>{g.sharePct.toFixed(1)}%</strong>
                    <span>{formatMoneyCompact(g.bondRune, g.bondRune * model.runePriceUsd, currencyMode)}</span>
                    <span>{g.addressCount.toLocaleString('en-US')} {g.addressCount === 1 ? 'address' : 'addresses'}</span>
                  </span>
                </li>
              {/each}
            </ul>
            <p class="bd-note">
              An address is not a person. One holder can use several addresses, and the bRUNE contract stands in for many depositors.
            </p>
          </section>

          <div class="bd-grid two">
            <!-- 2. Wallet sizes -->
            <section class="bd-card" aria-labelledby="bd-sizes">
              <header class="bd-head">
                <h2 id="bd-sizes"><span class="marker">▌</span> HOW BIG ARE THE WALLETS</h2>
                <span class="bd-scope">{excludeBrune ? 'EXCLUDING bRUNE' : 'ALL ADDRESSES'}</span>
              </header>
              <p class="bd-lede">
                The <strong>{sizeSummary.large.addressCount}</strong> addresses with 1M RUNE or more are
                <strong>{sizeSummary.large.addressPct.toFixed(0)}%</strong> of providers and hold
                <strong>{sizeSummary.large.bondPct.toFixed(0)}%</strong> of the bond.
                The <strong>{sizeSummary.small.addressCount}</strong> with under 10K are
                <strong>{sizeSummary.small.addressPct.toFixed(0)}%</strong> of providers and hold
                <strong>{sizeSummary.small.bondPct < 1 ? sizeSummary.small.bondPct.toFixed(1) : sizeSummary.small.bondPct.toFixed(0)}%</strong>.
              </p>
              <div class="size-table" role="table" aria-label="Addresses and bond by wallet size">
                <div class="size-row size-head" role="row">
                  <span role="columnheader" class="side-left">SHARE OF ADDRESSES <i class="swatch bar-count" aria-hidden="true"></i></span>
                  <span role="columnheader" class="size-label">BOND PER ADDRESS</span>
                  <span role="columnheader"><i class="swatch bar-bond" aria-hidden="true"></i> SHARE OF BOND</span>
                  <span role="columnheader" class="num" title="Bond-weighted average operator fee these addresses pay, leaving out 99.99–100% fee nodes">AVG FEE</span>
                </div>
                {#each model.walletSizeTiers as t (t.id)}
                  <button
                    type="button"
                    class="size-row"
                    class:selected={tierFilter === t.id}
                    role="row"
                    on:click={() => selectTier(t.id)}
                    title="Show these {t.bpCount} addresses in the provider list"
                  >
                    <span role="cell" class="pyr-cell side-left">
                      <span class="bar bar-count" style="flex-basis: calc((100% - var(--pyr-reserve)) * {barFraction(t.bpSharePct, sizeScale)})"></span>
                      <span class="bar-val">{formatSharePct(t.bpSharePct)} <em>({t.bpCount.toLocaleString('en-US')})</em></span>
                    </span>
                    <span role="cell" class="size-label">{t.label}</span>
                    <span role="cell" class="pyr-cell">
                      <span class="bar bar-bond" style="flex-basis: calc((100% - var(--pyr-reserve)) * {barFraction(t.bondSharePct, sizeScale)})"></span>
                      <span class="bar-val">{formatSharePct(t.bondSharePct)} <em>({formatCompact(t.totalBondRune, 1)})</em></span>
                    </span>
                    <span role="cell" class="num">{t.commercialWAvgFeePct !== null ? `${t.commercialWAvgFeePct.toFixed(1)}%` : '—'}</span>
                  </button>
                {/each}
              </div>
              <p class="bd-note">
                Grey bars grow left and count addresses; green bars grow right and count RUNE. Both use one scale; totals are in brackets.
                Click a row to list those addresses.
              </p>
            </section>

            <!-- 3. Concentration -->
            <section class="bd-card" aria-labelledby="bd-conc">
              <header class="bd-head">
                <h2 id="bd-conc"><span class="marker">▌</span> HOW CONCENTRATED IS IT</h2>
                <span class="bd-scope">{excludeBrune ? 'EXCLUDING bRUNE' : 'ALL ADDRESSES'}</span>
              </header>
              <p class="bd-lede">
                Of {concentration.addressCount.toLocaleString('en-US')} addresses, the largest
                <strong>{concentration.marks[2].rank ?? '—'}</strong> hold two thirds of the bond.
                The smaller half ({concentration.smallerHalfCount.toLocaleString('en-US')} addresses) holds
                <strong>{concentration.smallerHalfPct < 1 ? concentration.smallerHalfPct.toFixed(1) : concentration.smallerHalfPct.toFixed(0)}%</strong>.
              </p>
              <div class="stat-row">
                {#each concentration.marks as mark (mark.id)}
                  <div class="stat">
                    <span class="stat-value">{mark.rank ?? '—'}</span>
                    <span class="stat-label">largest addresses hold {mark.label} of the bond</span>
                  </div>
                {/each}
              </div>
              <div
                class="chart-canvas"
                use:echartsPlot={{ option: concentrationOption }}
                role="img"
                aria-label="Cumulative share of bond held by the largest N addresses"
              ></div>
              <div class="control-box">
                <span class="control-title">CONTROL OF NODES</span>
                <p>
                  A node depends on whoever supplies more than half of its bond. The fewest addresses that
                  together hold such a majority on:
                </p>
                <div class="stat-row compact">
                  {#each coalitionRows as row (row.id)}
                    <div class="stat">
                      <span class="stat-value">{row.minBps ?? '—'}</span>
                      <span class="stat-label">{row.label} of active nodes{row.targetNodes ? ` (${row.targetNodes} of ${model.coalition.totalNodes})` : ''}</span>
                    </div>
                  {/each}
                </div>
              </div>
            </section>
          </div>

          <div class="bd-grid two">
            <!-- 4. Fees -->
            <section class="bd-card" aria-labelledby="bd-fees">
              <header class="bd-head">
                <h2 id="bd-fees"><span class="marker">▌</span> WHAT PROVIDERS PAY IN FEES</h2>
                <span class="bd-scope">SHARE OF DELEGATED BOND</span>
              </header>
              <p class="bd-lede">
                Each operator sets a fee taken from the node's rewards before the rest is shared out. Weighted by bond,
                providers pay <strong>{model.feeEconomics.commercialExternalWAvgFeePct.toFixed(1)}%</strong> on average,
                leaving out nodes that charge 99.99–100%.
              </p>
              <div class="meter-list">
                {#each feeRows as tier (tier.id)}
                  <div class="meter-row" title="{tier.nodeCount} nodes · {tier.uniqueExternalBps} addresses · {formatWhole(tier.externalBondRune)} RUNE">
                    <span class="meter-label">{tier.label}</span>
                    <span class="bar-track">
                      <span class="bar" class:bar-bond={tier.id !== '99.99-100'} class:seg-probable-operator={tier.id === '99.99-100'} style="width: {barWidth(tier.externalSharePct, feeScale)}"></span>
                    </span>
                    <span class="meter-val">{tier.externalSharePct.toFixed(0)}% <em>{tier.nodeCount} {tier.nodeCount === 1 ? 'node' : 'nodes'}</em></span>
                  </div>
                {/each}
              </div>
              <p class="bd-note">
                Row labels are the operator fee. Bond on 99.99–100% fee nodes earns its lender almost nothing, so it is counted
                as a probable operator wallet above.
              </p>
            </section>

            <!-- 5. Rewards -->
            <section class="bd-card" aria-labelledby="bd-rewards">
              <header class="bd-head">
                <h2 id="bd-rewards"><span class="marker">▌</span> WHERE THE REWARDS GO</h2>
                <span class="bd-scope">ACCRUED THIS CHURN · {formatMoneyCompact(model.rewardSplit.totalCurrentAwardRune, model.rewardSplit.totalCurrentAwardUsd, currencyMode)}</span>
              </header>
              <p class="bd-lede">
                Of the rewards accrued since the last churn, <strong>{model.rewardSplit.externalNetPct.toFixed(0)}%</strong> goes to bonded addresses other than the operator's.
                Operators take <strong>{model.rewardSplit.combinedDirectOpPct.toFixed(0)}%</strong>:
                fees plus the return on their own bond.
              </p>
              <div
                class="seg-bar tall"
                role="img"
                aria-label={rewardParts.map((p) => `${p.label} ${p.pct.toFixed(1)}%`).join(', ')}
              >
                {#each rewardParts.filter((p) => p.pct > 0) as part (part.id)}
                  <span class="seg seg-{part.color}" style="flex-grow: {part.pct.toFixed(3)}" title="{part.label}: {part.pct.toFixed(1)}%">
                    {#if part.pct >= 6}{part.pct.toFixed(0)}%{/if}
                  </span>
                {/each}
              </div>
              <ul class="source-list">
                {#each rewardParts as part (part.id)}
                  <li>
                    <i class="swatch seg-{part.color}" aria-hidden="true"></i>
                    <div class="source-text">
                      <span class="source-name">{part.label}</span>
                      <span class="source-detail">{part.detail}</span>
                    </div>
                    <span class="source-num">
                      <strong>{part.pct.toFixed(1)}%</strong>
                      <span>{formatMoneyCompact(part.rune, part.usd, currencyMode)}</span>
                    </span>
                  </li>
                {/each}
              </ul>
              {#if model.rewardSplit.revenueToCapitalRatio}
                <p class="bd-note">
                  Operators supply {model.operatorLayers.directOpPct.toFixed(1)}% of the bond in their own name and
                  receive {model.rewardSplit.combinedDirectOpPct.toFixed(1)}% of the rewards:
                  {model.rewardSplit.revenueToCapitalRatio.toFixed(1)}× their share of capital.
                </p>
              {/if}
            </section>
          </div>

          <!-- 6. Nodes -->
          <section class="bd-card" aria-labelledby="bd-nodes">
            <header class="bd-head">
              <h2 id="bd-nodes"><span class="marker">▌</span> HOW EACH NODE IS FUNDED</h2>
              <span class="bd-scope">{model.summary.nodeCount} {scopeLabel.toUpperCase()} NODES</span>
            </header>
            <div class="bd-grid three">
              <div class="bd-sub">
                <h3>Providers per node</h3>
                <p class="bd-lede small">
                  The typical node has <strong>{model.summary.medianBpsPerNode.toFixed(0)}</strong> providers; the largest pool has
                  <strong>{model.summary.maxBpsOnNode}</strong>.
                </p>
                <div class="meter-list">
                  {#each model.nodePoolCohorts as c (c.id)}
                    <div class="meter-row" title="{c.label}: {c.bondSharePct.toFixed(1)}% of bond · {c.wAvgFeePct.toFixed(1)}% average fee">
                      <span class="meter-label">{cohortLabel(c)}</span>
                      <span class="bar-track"><span class="bar bar-bond" style="width: {barWidth(c.nodeCount, cohortScale)}"></span></span>
                      <span class="meter-val">{c.nodeCount} <em>{c.nodeCount === 1 ? 'node' : 'nodes'}</em></span>
                    </div>
                  {/each}
                </div>
              </div>

              <div class="bd-sub">
                <h3>Reliance on one provider</h3>
                <p class="bd-lede small">
                  On <strong>{majorityRow?.nodeCount ?? '—'} of {model.summary.nodeCount}</strong> nodes a single address supplies
                  at least half the bond.
                </p>
                <div class="meter-list">
                  {#each relianceRows as row (row.thresholdPct)}
                    <div class="meter-row" title="{formatCompact(row.totalBondRune)} RUNE on these nodes">
                      <span class="meter-label">≥ {row.thresholdPct}% from one</span>
                      <span class="bar-track"><span class="bar bar-bond" style="width: {barWidth(row.nodeCount, model.summary.nodeCount)}"></span></span>
                      <span class="meter-val">{row.nodeCount} <em>{row.nodeCount === 1 ? 'node' : 'nodes'}</em></span>
                    </div>
                  {/each}
                </div>
                <p class="bd-note">Rows overlap: a node at 95% is counted in every row up to 90%. Bars are out of all {model.summary.nodeCount} nodes.</p>
              </div>

              <div class="bd-sub">
                <h3>The operator's own stake</h3>
                <p class="bd-lede small">
                  Most operators put up almost none of their node's bond from the operator address itself.
                </p>
                <div class="stat-row stacked">
                  <div class="stat">
                    <span class="stat-value">{model.operatorLayers.lowSelfBondNodes}<small> / {model.summary.nodeCount}</small></span>
                    <span class="stat-label">nodes where the operator address holds under 1% of the bond</span>
                  </div>
                  <div class="stat">
                    <span class="stat-value">{model.operatorLayers.fullSelfBondNodes}<small> / {model.summary.nodeCount}</small></span>
                    <span class="stat-label">nodes bonded entirely by their operator</span>
                  </div>
                </div>
                <p class="bd-note">
                  Operators often bond from a separate cold wallet, which looks like an outside provider on-chain.
                </p>
              </div>
            </div>
          </section>

          <div class="bd-grid two">
            <!-- 7. bRUNE -->
            <section class="bd-card" aria-labelledby="bd-brune">
              <header class="bd-head">
                <h2 id="bd-brune"><span class="marker">▌</span> bRUNE LIQUID BONDING</h2>
                <a class="bd-link" href="https://thorchain.net/address/{model.bruneSpotlight.contract}" target="_blank" rel="noopener noreferrer">
                  CONTRACT ↗
                </a>
              </header>
              <p class="bd-lede">
                The rujira-brune contract pools deposits and bonds them across many nodes. It appears as one address,
                the <strong>#{model.bruneSpotlight.rank ?? '—'}</strong> largest, but represents many depositors.
              </p>
              <div class="stat-row">
                <div class="stat">
                  <span class="stat-value">{formatMoneyCompact(model.bruneSpotlight.activeBondRune, model.bruneSpotlight.activeBondUsd, currencyMode)}</span>
                  <span class="stat-label">bonded to active nodes, {model.bruneSpotlight.activeSharePct.toFixed(1)}% of active bond</span>
                </div>
                <div class="stat">
                  <span class="stat-value">{model.bruneSpotlight.activeNodeCount}<small> / {model.bruneSpotlight.totalActiveNodes}</small></span>
                  <span class="stat-label">active nodes it bonds to, run by {model.bruneSpotlight.uniqueOperatorCount} of {model.bruneSpotlight.totalActiveOperators} operators</span>
                </div>
                <div class="stat">
                  <span class="stat-value">{model.bruneSpotlight.wAvgFeePct.toFixed(1)}%</span>
                  <span class="stat-label">average operator fee it pays; at most {model.bruneSpotlight.maxHostSharePct.toFixed(0)}% of any one node's bond</span>
                </div>
              </div>
            </section>

            <!-- 8. Auto-payout -->
            <section class="bd-card" aria-labelledby="bd-payout">
              <header class="bd-head">
                <h2 id="bd-payout"><span class="marker">▌</span> AUTO-PAYOUT</h2>
                <button type="button" class="bd-link" on:click={() => { explorerTab = 'autopayouts'; }}>
                  ALL {model.autoPayoutSummary.positionCount} POSITIONS →
                </button>
              </header>
              <p class="bd-lede">
                By default rewards are added back to the bond. A provider can instead have some or all of them paid
                out to a wallet each churn.
              </p>
              <div class="stat-row">
                <div class="stat">
                  <span class="stat-value">{model.autoPayoutSummary.uniqueBpCount}</span>
                  <span class="stat-label">addresses use it, {model.autoPayoutSummary.uniqueBpSharePct.toFixed(1)}% of providers</span>
                </div>
                <div class="stat">
                  <span class="stat-value">{model.autoPayoutSummary.bondSharePct.toFixed(1)}%</span>
                  <span class="stat-label">of bond has it switched on ({formatCompact(model.autoPayoutSummary.totalBondRune)} RUNE)</span>
                </div>
                <div class="stat">
                  <span class="stat-value">{model.autoPayoutSummary.fullSweepCount}<small> / {model.autoPayoutSummary.positionCount}</small></span>
                  <span class="stat-label">positions pay out 100% of rewards; the rest pay out part</span>
                </div>
              </div>
            </section>
          </div>
        </div>

      <!-- TAB 3: TIERS, COHORTS & STATUS REFERENCE TABLES -->
      {:else if explorerTab === 'breakdown'}
        <div class="ref-tables-grid">
          <div class="ref-card">
            <div class="sub-panel-head">
              <span>WALLET SIZE TIERS ({excludeBrune ? 'EOAs ONLY' : 'ALL BPs'})</span>
              <span class="sub-hint">CLICK ANY ROW TO FILTER DIRECTORY</span>
            </div>
            <div class="table-scroll">
              <table class="term-table compact">
                <thead>
                  <tr>
                    <th>TIER (RUNE)</th>
                    <th class="num">BPs</th>
                    <th class="num">% BPs</th>
                    <th class="num">BOND ({currencyMode.toUpperCase()})</th>
                    <th class="num">% BOND</th>
                    <th class="num">AVG NODES</th>
                    <th class="num">COMM. FEE</th>
                  </tr>
                </thead>
                <tbody>
                  {#each model.walletSizeTiers as t}
                    <tr class="bp-row" on:click={() => { tierFilter = t.id; explorerTab = 'providers'; }}>
                      <td><strong>{t.label}</strong></td>
                      <td class="num">{t.bpCount}</td>
                      <td class="num dim">{t.bpSharePct.toFixed(1)}%</td>
                      <td class="num white-col">{formatMoney(t.totalBondRune, t.totalBondUsd, currencyMode)}</td>
                      <td class="num"><strong>{t.bondSharePct.toFixed(2)}%</strong></td>
                      <td class="num">{t.avgNodesPerBp.toFixed(2)}</td>
                      <td class="num amber">{t.commercialWAvgFeePct !== null ? `${t.commercialWAvgFeePct.toFixed(2)}%` : '—'}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>

          <div class="ref-card">
            <div class="sub-panel-head">
              <span>HOW SPREAD OUT IS EACH PROVIDER</span>
              <span class="sub-hint">{model.providers.length} ADDRESSES</span>
            </div>
            <p class="bd-note">
              Each address is counted twice: once by how many nodes it bonds to, and once by how many different
              operators run those nodes. One operator can run several nodes, so bonding to more nodes does not
              always mean relying on more operators.
              {#if singleSpread}
                <strong>{singleSpread.byNodesCount}</strong> addresses ({singleSpread.byNodesBpPct.toFixed(0)}%) bond to a single node,
                and <strong>{singleSpread.byOpsCount}</strong> ({singleSpread.byOpsBpPct.toFixed(0)}%) depend on a single operator.
              {/if}
            </p>
            <div class="table-scroll">
              <table class="term-table compact">
                <thead>
                  <tr class="group-head">
                    <th rowspan="2">BONDS TO</th>
                    <th class="num" colspan="2">THAT MANY NODES</th>
                    <th class="num" colspan="2">THAT MANY OPERATORS</th>
                  </tr>
                  <tr class="group-head">
                    <th class="num">ADDRESSES</th>
                    <th class="num">% OF BOND</th>
                    <th class="num">ADDRESSES</th>
                    <th class="num">% OF BOND</th>
                  </tr>
                </thead>
                <tbody>
                  {#each model.diversification as row}
                    <tr>
                      <td><strong>{row.label}</strong></td>
                      <td class="num">{row.byNodesCount} <span class="dim">({row.byNodesBpPct.toFixed(0)}%)</span></td>
                      <td class="num">{row.byNodesBondPct.toFixed(1)}%</td>
                      <td class="num">{row.byOpsCount} <span class="dim">({row.byOpsBpPct.toFixed(0)}%)</span></td>
                      <td class="num">{row.byOpsBondPct.toFixed(1)}%</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>

          <div class="ref-card">
            <div class="sub-panel-head">
              <span>PER-NODE POOL COHORTS</span>
              <span class="sub-hint">MEDIAN {model.summary.medianBpsPerNode.toFixed(0)} · MAX {model.summary.maxBpsOnNode} BPs/NODE</span>
            </div>
            <div class="table-scroll">
              <table class="term-table compact">
                <thead>
                  <tr>
                    <th>COHORT</th>
                    <th class="num">NODES</th>
                    <th class="num">BOND ({currencyMode.toUpperCase()})</th>
                    <th class="num">% BOND</th>
                    <th class="num">W-AVG FEE</th>
                    <th class="num">AVG TOP-1 %</th>
                  </tr>
                </thead>
                <tbody>
                  {#each model.nodePoolCohorts as c}
                    <tr>
                      <td><strong>{c.label}</strong></td>
                      <td class="num">{c.nodeCount} <span class="dim">({c.nodeSharePct.toFixed(1)}%)</span></td>
                      <td class="num white-col">{formatMoney(c.totalBondRune, c.totalBondUsd, currencyMode)}</td>
                      <td class="num">{c.bondSharePct.toFixed(2)}%</td>
                      <td class="num amber">{c.wAvgFeePct.toFixed(2)}%</td>
                      <td class="num">{c.avgTop1SharePct.toFixed(1)}%</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>

          <div class="ref-card">
            <div class="sub-panel-head">
              <span>CAPITAL COMPOSITION BY NODE STATUS</span>
              <span class="sub-hint">ALL {model.statusGroups.reduce((s, g) => s + g.nodeCount, 0)} BONDED NODES</span>
            </div>
            <div class="table-scroll">
              <table class="term-table compact">
                <thead>
                  <tr>
                    <th>NODE STATUS</th>
                    <th class="num">NODES</th>
                    <th class="num">TOTAL BOND ({currencyMode.toUpperCase()})</th>
                    <th class="num">DIRECT OP %</th>
                    <th class="num">EXTERNAL %</th>
                  </tr>
                </thead>
                <tbody>
                  {#each model.statusGroups as g}
                    <tr>
                      <td><strong>{g.label}</strong></td>
                      <td class="num">{g.nodeCount}</td>
                      <td class="num white-col">{formatMoney(g.totalBondRune, g.totalBondUsd, currencyMode)}</td>
                      <td class="num amber">{g.directOpPct.toFixed(2)}%</td>
                      <td class="num">{g.externalPct.toFixed(2)}%</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <div class="standby-strip">
          <span class="marker">▌</span>
          <strong>STANDBY QUEUE OVERLAP:</strong>
          <span>{formatCompact(model.standbyOverlap.nonActiveBondRune)} RUNE ({formatCompactUsd(model.standbyOverlap.nonActiveBondUsd)}) non-active bond across {model.standbyOverlap.nonActiveBpCount} BPs</span>
          <span class="sep">·</span>
          <span>Ready Standby: <strong class="accent">{model.standbyOverlap.readyStandbyNodeCount} nodes ({formatCompact(model.standbyOverlap.readyStandbyBondRune)} RUNE)</strong></span>
          <span class="sep">·</span>
          <span>Already Active BPs supply <strong>{model.standbyOverlap.overlapBondPct.toFixed(1)}%</strong> ({model.standbyOverlap.overlapBpCount} BPs) vs Standby-only <strong>{model.standbyOverlap.standbyOnlyBondPct.toFixed(1)}%</strong> ({model.standbyOverlap.standbyOnlyBpCount} BPs)</span>
        </div>

      <!-- TAB 4: AUTO-PAYOUT POSITIONS -->
      {:else if explorerTab === 'autopayouts'}
        <div class="table-scroll">
          <table class="term-table">
            <thead>
              <tr>
                <th class="col-num">#</th>
                <th>BP ADDRESS</th>
                <th>NODE</th>
                <th>STATUS</th>
                <th class="num">BOND ({currencyMode.toUpperCase()})</th>
                <th class="num">SWEEP %</th>
                <th class="num">ROUTED WEIGHT (RUNE)</th>
                <th>TARGET TYPE</th>
                <th>PAYOUT TARGET</th>
              </tr>
            </thead>
            <tbody>
              {#if filteredAutoPayouts.length === 0}
                <tr>
                  <td colspan="9" class="empty-row">No auto-payout positions match the current search.</td>
                </tr>
              {:else}
                {#each filteredAutoPayouts as r, idx (`${r.bondAddress}:${r.nodeAddress}`)}
                  <tr class="bp-row">
                    <td class="col-num dim">{idx + 1}</td>
                    <td>
                      <a class="addr-link" href="https://thorchain.net/address/{r.bondAddress}" target="_blank" rel="noopener noreferrer">
                        {r.midAddr}
                      </a>
                    </td>
                    <td>
                      <a class="addr-link dim" href="https://thorchain.net/node/{r.nodeAddress}" target="_blank" rel="noopener noreferrer">
                        .{r.shortNode}
                      </a>
                    </td>
                    <td><span class="tag" class:ok={r.nodeStatus.toLowerCase() === 'active'} class:dim={r.nodeStatus.toLowerCase() !== 'active'}>{r.nodeStatus.toUpperCase()}</span></td>
                    <td class="num white-col">{formatMoney(r.bondRune, r.bondUsd, currencyMode)}</td>
                    <td class="num" class:amber={r.isFullSweep}>{r.payoutPct.toFixed(1)}%</td>
                    <td class="num">{formatWhole(r.routedWeightRune)}</td>
                    <td>
                      <span class="tag" class:info={r.targetType === 'thorname'} class:ok={r.targetType === 'address'} class:dim={r.targetType === 'self'}>
                        {r.targetType.toUpperCase()}
                      </span>
                    </td>
                    <td>
                      {#if r.targetType === 'self'}
                        <span class="dim">self (bond address)</span>
                      {:else if r.targetType === 'address'}
                        <a class="addr-link" href="https://thorchain.net/address/{r.payoutTarget}" target="_blank" rel="noopener noreferrer">
                          {r.payoutTarget.slice(0, 10)}…{r.payoutTarget.slice(-6)}
                        </a>
                      {:else}
                        <strong class="accent">{r.payoutTarget}</strong>
                      {/if}
                    </td>
                  </tr>
                {/each}
              {/if}
            </tbody>
          </table>
        </div>
      {/if}
    </section>

    <!-- Methodology & Caveats Footer Block -->
    <section class="block method-block" aria-label="Methodology and analytical caveats">
      <div class="sub-panel-head">
        <span><span class="marker">▌</span> METHODOLOGY &amp; ON-CHAIN CAVEATS</span>
        <span class="sub-hint">LIVE DERIVATION FROM /THORCHAIN/NODES + /THORCHAIN/NETWORK</span>
      </div>
      <div class="method-grid">
        <p><strong>Address ≠ Human Entity:</strong> One whale or operator may split funds across multiple <code>thor1…</code> addresses (raising true entity concentration), while <code>rujira-brune</code> aggregates many retail/DeFi liquid stakers behind one contract address. Toggle <code>EXCL. bRUNE</code> above to compare EOA-only figures.</p>
        <p><strong>Operator Bond Floor:</strong> Operators routinely use a low-balance hot wallet as <code>node_operator_address</code> while bonding from cold wallets. Direct operator bond plus real cross-node operators plus non-operator bond on ≥99.99%-fee nodes gives a defensible on-chain lower bound; operator cold wallets on 10%–20%-fee pooled nodes are unobservable on-chain.</p>
        <p><strong>Node-Majority Coalition:</strong> Solves the exact minimum number of BP addresses required to hold strictly &gt;50% of bond on ≥1/3, &gt;1/2, and ≥2/3 of Active nodes via forced-core graph reduction and branch search, contrasting against naive Top-N-by-bond selection.</p>
        <p><strong>Protocol Reward Formula:</strong> Current-churn award splits follow ThorNode's <code>BondProviders</code> mechanics: <code>node_operator_fee / 10,000</code> is credited first to <code>node_operator_address</code>, and the remaining award is distributed pro-rata by bond across all funded providers.</p>
      </div>
    </section>
  {/if}
</div>

<style>
  .bp-page {
    width: 100%;
    max-width: 1440px;
    margin: 0 auto;
    padding: 24px 24px 56px;
    color: var(--term-text-body);
    font-family: var(--term-font-body);
  }

  /* Command-line header */
  .cmd-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-family: var(--term-font-mono);
    font-size: 12px;
    color: var(--term-text-3);
    margin-bottom: 18px;
  }
  .cmd-left { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .cmd-prompt { color: var(--term-accent); font-weight: 700; }
  .cmd-verb { color: var(--term-text); font-weight: 700; }
  .cmd-args { color: var(--term-text-3); }
  .cmd-right { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .meta-asof { font-size: 11px; color: var(--term-text-2); letter-spacing: 0.06em; }

  /* Title row */
  .title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: 14px 20px;
    margin-bottom: 16px;
  }
  .title-left { display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px; flex: 1 1 520px; min-width: 0; }
  .page-title {
    margin: 0;
    font-family: var(--term-font-mono);
    font-size: 30px;
    font-weight: 800;
    letter-spacing: 0.06em;
    line-height: 1.1;
    color: var(--term-text);
    text-transform: uppercase;
    flex-basis: 100%;
  }
  .cursor { color: var(--term-accent); animation: blink 1s steps(2, start) infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  @keyframes pulse-dot { 50% { opacity: 0.45; } }

  .page-lede {
    flex: 0 0 100%;
    margin: 0 0 8px;
    font-size: 14px;
    line-height: 1.5;
    color: var(--term-text-2);
  }
  .ticker-chip {
    font-family: var(--term-font-mono);
    font-size: 11px;
    color: var(--term-text-2);
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    padding: 3px 8px;
    letter-spacing: 0.06em;
  }
  .ticker-chip strong { color: var(--term-text); }
  .title-switches { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }

  .seg-group { display: inline-flex; border: 1px solid var(--term-border); background: var(--term-surface); }
  .seg-btn {
    border: none;
    border-right: 1px solid var(--term-border);
    background: transparent;
    color: var(--term-text-3);
    font-family: var(--term-font-mono);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    padding: 5px 9px;
    cursor: pointer;
    transition: background var(--term-transition), color var(--term-transition);
  }
  .seg-btn:last-child { border-right: none; }
  .seg-btn:hover { color: var(--term-text); background: var(--term-surface-hover); }
  .seg-btn.active { background: var(--term-accent-soft); color: var(--term-accent); font-weight: 700; }

  .rule {
    height: 1px;
    background: linear-gradient(90deg, var(--term-accent) 0%, var(--term-border) 14%, var(--term-border) 100%);
    margin-bottom: 22px;
  }

  /* Status pills & buttons */
  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: var(--term-font-mono);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.1em;
    padding: 3px 8px;
    border-radius: 9999px;
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    color: var(--term-text-3);
    text-transform: uppercase;
  }
  .status-pill.ok { border-color: var(--term-accent-edge); color: var(--term-accent); }
  .status-pill.warn { border-color: var(--term-amber-edge); color: var(--term-amber); }
  .status-dot { width: 6px; height: 6px; border-radius: 9999px; background: var(--term-text-6); }
  .status-dot.ok { background: var(--term-accent); box-shadow: var(--term-accent-glow); }
  .status-dot.warn { background: var(--term-amber); }
  .status-dot.pulse { animation: pulse-dot 2s infinite; }

  .bracket-btn,
  .bracket-link {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    font-family: var(--term-font-mono);
    font-size: 11px;
    color: var(--term-text-2);
    background: transparent;
    border: 1px solid var(--term-border);
    padding: 4px 9px;
    cursor: pointer;
    text-decoration: none;
    transition: border-color var(--term-transition), color var(--term-transition);
  }
  .bracket-btn:hover:not(:disabled),
  .bracket-link:hover { border-color: var(--term-accent); color: var(--term-accent); }
  .bracket-btn:disabled { opacity: 0.5; cursor: wait; }
  .b-char { color: var(--term-text-5); }
  .b-key { color: var(--term-accent); font-weight: 700; }

  /* Alerts & loading */
  .alert {
    display: flex;
    align-items: center;
    gap: 10px;
    font-family: var(--term-font-mono);
    font-size: 12px;
    padding: 10px 14px;
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    margin-bottom: 14px;
  }
  .alert.err .alert-tag { color: var(--term-error); font-weight: 800; }
  .alert.warn .alert-tag { color: var(--term-amber); font-weight: 800; }
  .alert-msg { flex: 1; color: var(--term-text-2); }

  .loading-shell {
    display: flex;
    align-items: center;
    gap: 12px;
    font-family: var(--term-font-mono);
    font-size: 12px;
    letter-spacing: 0.08em;
    padding: 36px 20px;
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    color: var(--term-text-3);
  }
  .marquee { color: var(--term-accent); font-weight: 700; }

  /* 4-up Flush Metric Grid */
  .metric-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border: 1px solid var(--term-border);
    background: var(--term-surface);
    margin-bottom: 24px;
  }
  .metric-cell {
    padding: 18px 20px;
    border-right: 1px solid var(--term-border);
    display: flex;
    flex-direction: column;
    gap: 8px;
    transition: background var(--term-transition);
    min-height: 128px;
  }
  .metric-cell:last-child { border-right: none; }
  .metric-cell:hover { background: var(--term-surface-hover); }
  .metric-head {
    display: flex;
    align-items: center;
    gap: 7px;
    font-family: var(--term-font-mono);
    font-size: 11px;
    letter-spacing: 0.1em;
    color: var(--term-text-2);
  }
  .metric-idx { color: var(--term-accent); font-weight: 700; }
  .metric-label { font-weight: 700; color: var(--term-text-body); }
  .metric-value {
    font-family: var(--term-font-mono);
    font-size: 28px;
    font-weight: 800;
    line-height: 1.15;
    color: var(--term-text);
    font-variant-numeric: tabular-nums;
  }
  .metric-slash {
    color: var(--term-text-3);
    font-weight: 500;
    margin: 0 5px;
  }
  .metric-unit {
    font-size: 13px;
    font-weight: 600;
    color: var(--term-text-2);
    letter-spacing: 0.06em;
    margin-left: 5px;
  }
  .metric-sub { font-family: var(--term-font-mono); font-size: 11.5px; color: var(--term-text-3); font-variant-numeric: tabular-nums; }

  /* Blocks */
  .block {
    background: var(--term-surface);
    border: 1px solid var(--term-border);
    padding: 20px 22px 24px;
    margin-bottom: 24px;
  }
  .marker { color: var(--term-accent); font-family: var(--term-font-mono); }

  /* Compact Active Bond Over Time chart block */
  .bond-history-block {
    padding: 12px 16px 10px;
    margin-bottom: 18px;
  }
  .bond-history-block.collapsed {
    padding: 10px 16px;
  }
  .bond-history-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 16px;
    margin-bottom: 6px;
  }
  .bond-history-block.collapsed .bond-history-head {
    margin-bottom: 0;
  }
  .bond-history-title-wrap {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px 14px;
    min-width: 0;
  }
  .bond-history-title {
    margin: 0;
    white-space: nowrap;
  }
  .bond-history-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0;
    border: 0;
    background: transparent;
    font-family: var(--term-font-mono);
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: var(--term-text);
    cursor: pointer;
    transition: color var(--term-transition);
  }
  .bond-history-toggle:hover {
    color: var(--term-info);
  }
  .bond-history-toggle:focus-visible {
    outline: 1px solid var(--term-info);
    outline-offset: 3px;
  }
  .bh-caret {
    color: var(--term-text-3);
    font-size: 11px;
    width: 10px;
    text-align: center;
  }
  .bond-history-toggle:hover .bh-caret {
    color: var(--term-info);
  }
  .bond-history-stats {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 8px;
    font-family: var(--term-font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .bh-stat strong { font-weight: 700; }
  .bh-stat.rune strong { color: var(--term-info); }
  .bh-stat.usd strong { color: var(--term-amber); }
  .bh-stat small { margin-left: 4px; font-size: 11px; color: var(--term-text-3); }
  .bh-stat small.pos { color: var(--term-accent); }
  .bh-stat small.neg { color: var(--term-error); }
  .bh-span {
    margin-left: 4px;
    font-size: 10.5px;
    color: var(--term-text-4);
    letter-spacing: 0.04em;
  }
  .bh-zoom-pill {
    padding: 1px 5px;
    border: 1px solid rgba(120, 176, 255, 0.45);
    background: rgba(120, 176, 255, 0.12);
    color: var(--term-info);
    font-family: var(--term-font-mono);
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.1em;
  }
  .bond-history-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 12px;
  }
  .bh-mode-group {
    display: inline-flex;
    align-items: center;
    border: 1px solid var(--term-border);
    background: var(--term-surface-deep);
  }
  .bh-mode-btn {
    min-height: 26px;
    padding: 3px 8px;
    border: 0;
    border-right: 1px solid var(--term-border);
    border-radius: 0;
    background: transparent;
    color: var(--term-text-4);
    font-family: var(--term-font-mono);
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.06em;
    cursor: pointer;
    transition: background var(--term-transition), color var(--term-transition);
  }
  .bh-mode-btn:last-child { border-right: 0; }
  .bh-mode-btn:hover { color: var(--term-text); background: var(--term-surface-hover); }
  .bh-mode-btn.active {
    background: rgba(120, 176, 255, 0.14);
    color: var(--term-info);
    font-weight: 700;
  }
  .bh-legend, .bh-ranges {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .bh-legend {
    padding-right: 10px;
    border-right: 1px solid var(--term-border);
  }
  .bh-series-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-height: 26px;
    padding: 3px 7px;
    border: 1px solid var(--term-border);
    border-radius: 0;
    background: transparent;
    color: var(--term-text-2);
    font-family: var(--term-font-mono);
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.06em;
    cursor: pointer;
  }
  .bh-series-btn.rune:not(.off) { color: var(--term-info); border-color: rgba(120, 176, 255, 0.42); }
  .bh-series-btn.usd:not(.off) { color: var(--term-amber); border-color: rgba(242, 190, 54, 0.35); }
  .bh-series-btn.off { opacity: 0.4; }
  .bh-swatch {
    width: 8px;
    height: 2px;
    display: inline-block;
  }
  .bh-swatch.rune { background: var(--term-info); }
  .bh-swatch.usd { background: var(--term-amber); }
  .bh-range-btn {
    min-height: 26px;
    padding: 3px 6px;
    border: 1px solid transparent;
    border-radius: 0;
    background: transparent;
    color: var(--term-text-4);
    font-family: var(--term-font-mono);
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
  }
  .bh-range-btn:hover,
  .bh-range-btn.active {
    border-color: var(--term-border);
    color: var(--term-accent);
  }
  .bh-zoom-controls {
    display: flex;
    align-items: center;
    gap: 4px;
    padding-left: 10px;
    border-left: 1px solid var(--term-border);
  }
  .bh-zoom-btn {
    min-height: 26px;
    padding: 3px 6px;
    border: 1px solid var(--term-border);
    border-radius: 0;
    background: transparent;
    color: var(--term-text-3);
    font-family: var(--term-font-mono);
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.05em;
    cursor: pointer;
    transition: color var(--term-transition), border-color var(--term-transition), background var(--term-transition);
  }
  .bh-zoom-btn:hover:not(:disabled),
  .bh-zoom-btn:focus-visible:not(:disabled) {
    border-color: var(--term-info);
    color: var(--term-info);
    outline: none;
  }
  .bh-zoom-btn.reset.active {
    border-color: rgba(120, 176, 255, 0.45);
    background: rgba(120, 176, 255, 0.1);
    color: var(--term-info);
  }
  .bh-zoom-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  .bh-zoom-hint {
    margin-top: 4px;
    text-align: right;
    font-family: var(--term-font-mono);
    font-size: 10px;
    letter-spacing: 0.08em;
    color: var(--term-text-5, #666);
  }
  .bond-history-state {
    height: 205px;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    font-family: var(--term-font-mono);
    font-size: 11px;
    letter-spacing: 0.08em;
    color: var(--term-text-3);
  }
  .bond-history-state.err { color: var(--term-error); }
  @media (max-width: 640px) {
    .bond-history-state { height: 170px; }
    .bh-legend { padding-right: 0; border-right: 0; }
    .bh-zoom-controls { padding-left: 0; border-left: 0; }
    .bh-zoom-hint { text-align: left; }
  }

  /* Breakdown tab */
  .chart-canvas { width: 100%; height: 250px; }
  .sub-panel-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-family: var(--term-font-mono);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.09em;
    color: var(--term-text-body);
  }
  .sub-hint { font-size: 10.5px; font-weight: 600; color: var(--term-text-3); letter-spacing: 0.06em; }

  .bd {
    --bd-operator: #f2be36;
    --bd-probable: #9a7420;
    --bd-brune: #78b0ff;
    --bd-provider: #18e078;
    --bd-count: #8c8c8c;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .bd-intro {
    margin: 0;
    max-width: 92ch;
    font-size: 14px;
    line-height: 1.6;
    color: var(--term-text-2);
  }
  .bd-intro strong, .bd-lede strong { color: var(--term-text); font-weight: 700; }
  .bd-grid { display: grid; gap: 16px; }
  .bd-grid.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .bd-grid.three { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 24px; }
  .bd-card {
    border: 1px solid var(--term-border-faint);
    background: var(--term-surface-inset);
    padding: 16px 18px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }
  .bd-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px 12px;
  }
  .bd-head h2 {
    margin: 0;
    font-family: var(--term-font-mono);
    font-size: 14px;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: var(--term-text);
  }
  .bd-scope, .bd-link {
    font-family: var(--term-font-mono);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.08em;
    color: var(--term-text-3);
  }
  .bd-link {
    background: transparent;
    border: none;
    padding: 0;
    cursor: pointer;
    text-decoration: none;
    color: var(--term-info);
  }
  .bd-link:hover { color: var(--term-accent); }
  .bd-lede {
    margin: 0;
    max-width: 78ch;
    font-size: 14px;
    line-height: 1.55;
    color: var(--term-text-2);
  }
  .bd-lede.small { font-size: 13px; }
  .bd-note {
    margin: 0;
    font-size: 13px;
    line-height: 1.5;
    color: var(--term-text-3);
  }
  .bd-sub { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  .bd-sub h3 {
    margin: 0;
    font-family: var(--term-font-mono);
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--term-text-body);
  }

  /* Segmented bar: one whole split into parts, separated by a surface gap */
  .seg-bar { display: flex; gap: 2px; width: 100%; }
  .seg-bar.tall { height: 28px; }
  .seg {
    flex-basis: 0;
    min-width: 0;
    display: flex;
    align-items: center;
    padding-left: 7px;
    overflow: visible;
    white-space: nowrap;
    font-family: var(--term-font-mono);
    font-size: 12px;
    font-weight: 700;
    color: #080808;
  }
  .seg-operator { background: var(--bd-operator); }
  .seg-probable-operator { background: var(--bd-probable); }
  .seg.seg-probable-operator { color: #ffffff; }
  .seg-brune { background: var(--bd-brune); }
  .seg-provider { background: var(--bd-provider); }
  .swatch { display: inline-block; width: 10px; height: 10px; flex-shrink: 0; }

  .source-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
  .source-list li {
    display: grid;
    grid-template-columns: 10px minmax(0, 1fr) auto;
    align-items: start;
    gap: 10px;
    padding: 8px 0;
    border-top: 1px solid var(--term-border-faint);
  }
  .source-list li:first-child { border-top: none; }
  .source-list .swatch { margin-top: 5px; }
  .source-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .source-name { font-size: 14px; font-weight: 600; color: var(--term-text); }
  .source-detail { font-size: 13px; line-height: 1.45; color: var(--term-text-3); }
  .source-num {
    display: grid;
    grid-auto-flow: column;
    align-items: baseline;
    gap: 14px;
    font-family: var(--term-font-mono);
    font-size: 12px;
    color: var(--term-text-2);
    font-variant-numeric: tabular-nums;
    text-align: right;
    white-space: nowrap;
  }
  .source-num strong { font-size: 14px; color: var(--term-text); min-width: 52px; }
  .source-num span { min-width: 96px; }

  /* Bars on a shared baseline */
  .bar-track { display: block; height: 10px; background: var(--term-border-faint); min-width: 0; }
  .bar { display: block; height: 100%; }
  .bar-bond { background: var(--bd-provider); }
  .bar-count { background: var(--bd-count); }

  .size-table { --pyr-reserve: 88px; display: flex; flex-direction: column; }
  .size-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 92px minmax(0, 1fr) 50px;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 10px 4px;
    border: none;
    border-top: 1px solid var(--term-border-faint);
    background: transparent;
    color: var(--term-text-body);
    font-family: var(--term-font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    text-align: left;
  }
  button.size-row { cursor: pointer; }
  button.size-row:hover, button.size-row:focus-visible { background: var(--term-accent-soft); outline: none; }
  button.size-row.selected { box-shadow: inset 2px 0 0 var(--term-accent); background: var(--term-accent-soft); }
  .size-head {
    border-top: none;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: var(--term-text-3);
  }
  .size-head span { display: flex; align-items: center; gap: 6px; }
  .size-head .side-left, .size-row .num { justify-content: flex-end; text-align: right; }
  .size-row .size-label { justify-content: center; text-align: center; font-weight: 600; color: var(--term-text); }
  .size-head .size-label { color: var(--term-text-3); font-weight: 700; }
  .pyr-cell { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .pyr-cell.side-left { flex-direction: row-reverse; }
  .pyr-cell .bar { flex-grow: 0; flex-shrink: 0; height: 14px; }
  .bar-val, .meter-val { color: var(--term-text); white-space: nowrap; }
  .meter-val { text-align: right; }
  .bar-val em, .meter-val em { font-style: normal; color: var(--term-text-3); }
  .meter-val em { margin-left: 4px; }

  .meter-list { display: flex; flex-direction: column; gap: 9px; }
  .meter-row {
    display: grid;
    grid-template-columns: 124px minmax(0, 1fr) 108px;
    align-items: center;
    gap: 12px;
    font-family: var(--term-font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .meter-label { color: var(--term-text-2); font-weight: 600; }

  /* Figures */
  .stat-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px 18px; }
  .stat-row.stacked { grid-template-columns: 1fr; }
  .stat { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .stat-value {
    font-family: var(--term-font-mono);
    font-size: 24px;
    font-weight: 800;
    line-height: 1.1;
    color: var(--term-text);
  }
  .stat-row.compact .stat-value { font-size: 20px; }
  .stat-value small { font-size: 13px; font-weight: 600; color: var(--term-text-3); }
  .stat-label { font-size: 13px; line-height: 1.4; color: var(--term-text-3); }

  .control-box {
    border-top: 1px solid var(--term-border-faint);
    padding-top: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .control-title {
    font-family: var(--term-font-mono);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.09em;
    color: var(--term-text-body);
  }
  .control-box p { margin: 0; font-size: 13px; line-height: 1.5; color: var(--term-text-2); }

  /* Explorer Toolbar */
  .toolbar-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 16px;
    border-bottom: 1px solid var(--term-border);
    padding-bottom: 10px;
  }
  .tab-strip { display: flex; flex-wrap: wrap; gap: 8px; }
  .tab-btn {
    border: 1px solid var(--term-border);
    background: var(--term-surface-inset);
    color: var(--term-text-2);
    font-family: var(--term-font-mono);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    padding: 5px 9px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
  }
  .tab-btn:hover { border-color: var(--term-accent); color: var(--term-text); }
  .tab-btn.active { border-color: var(--term-accent); background: var(--term-accent-soft); color: var(--term-accent); }
  .tab-count { font-size: 10.5px; color: var(--term-text-3); }
  .tab-btn.active .tab-count { color: var(--term-accent); }

  .search-wrap {
    display: flex;
    align-items: center;
    gap: 6px;
    border: 1px solid var(--term-border);
    background: var(--term-surface-inset);
    padding: 4px 8px;
    min-width: 220px;
    flex: 1 1 240px;
    max-width: 340px;
  }
  .search-wrap:focus-within { border-color: var(--term-accent); }
  .search-prefix { font-family: var(--term-font-mono); color: var(--term-accent); font-weight: 700; font-size: 12px; }
  .search-wrap input {
    border: none;
    background: transparent;
    color: var(--term-text);
    font-family: var(--term-font-mono);
    font-size: 12px;
    width: 100%;
    outline: none;
  }
  .search-wrap input::placeholder { color: var(--term-text-5); }
  .clear-btn { background: transparent; border: none; color: var(--term-text-3); font-size: 14px; cursor: pointer; padding: 0 4px; }
  .clear-btn:hover { color: var(--term-accent); }

  .toolbar-filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 14px;
  }
  .filter-pills { display: flex; flex-wrap: wrap; gap: 8px; }
  .filter-pill {
    font-family: var(--term-font-mono);
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.06em;
    padding: 4px 8px;
    border: 1px solid var(--term-border);
    background: transparent;
    color: var(--term-text-3);
    cursor: pointer;
  }
  .filter-pill:hover { color: var(--term-text); border-color: var(--term-border-strong); }
  .filter-pill.active { border-color: var(--term-accent); background: var(--term-accent-soft); color: var(--term-accent); }
  .filter-pill.tier-active { border-color: var(--term-amber); background: var(--term-amber-soft); color: var(--term-amber); }
  .row-counter { font-family: var(--term-font-mono); font-size: 11px; color: var(--term-text-3); }

  /* Tables */
  .table-scroll {
    width: 100%;
    overflow-x: auto;
    container-type: inline-size;
    border: 1px solid var(--term-border);
    background: var(--term-surface-deep);
  }
  .term-table {
    width: 100%;
    border-collapse: collapse;
    font-family: var(--term-font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .term-table.compact { font-size: 11.5px; }
  .term-table thead tr.group-head th { position: static; }
  .term-table thead tr.group-head th[colspan] { border-left: 1px solid var(--term-border-faint); text-align: center; }
  .ref-card .bd-note strong { color: var(--term-text); }
  .term-table thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--term-surface);
    color: var(--term-text-body);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-align: left;
    padding: 12px 10px;
    border-bottom: 1px solid var(--term-border);
    white-space: nowrap;
    user-select: none;
  }
  .term-table thead th.sortable { cursor: pointer; }
  .term-table thead th.sortable:hover { color: var(--term-accent); }
  .term-table th.num,
  .term-table td.num { text-align: right; }
  .term-table tbody tr { border-bottom: 1px solid var(--term-border-faint); color: var(--term-text-body); }
  .term-table tbody td { padding: 11px 10px; white-space: nowrap; vertical-align: middle; }
  .bp-row { cursor: pointer; transition: background var(--term-transition); }
  .bp-row:hover { background: var(--term-surface-hover); }
  .bp-row.expanded { background: var(--term-accent-soft); }
  .bp-row.is-brune { box-shadow: inset 2px 0 0 var(--term-info); }

  .bp-suffix { display: none; }
  .col-num { width: 34px; text-align: right; }
  .chev { color: var(--term-text-3); margin-right: 5px; font-size: 11px; }
  .addr-link { color: var(--term-text); text-decoration: none; font-weight: 600; }
  .addr-link:hover { color: var(--term-accent); text-decoration: underline; }
  .copy-mini {
    background: transparent;
    border: none;
    color: var(--term-text-4);
    font-family: var(--term-font-mono);
    font-size: 11px;
    cursor: pointer;
    padding: 1px 4px;
    margin-left: 3px;
  }
  .copy-mini:hover { color: var(--term-accent); }

  .tag {
    display: inline-block;
    font-family: var(--term-font-mono);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.06em;
    padding: 1px 5px;
    border: 1px solid var(--term-border);
    color: var(--term-text-3);
  }
  .tag.ok { color: var(--term-accent); border-color: var(--term-accent-edge); background: var(--term-accent-soft); }
  .tag.warn,
  .tag.amber { color: var(--term-amber); border-color: var(--term-amber-edge); background: var(--term-amber-soft); }
  .tag.info { color: var(--term-info); border-color: rgba(120, 176, 255, 0.45); background: rgba(120, 176, 255, 0.1); }
  .tag.bright { color: var(--term-text); border-color: var(--term-border-strong); }
  .tag.dim { color: var(--term-text-4); }

  .mini-pill {
    display: inline-block;
    margin-left: 4px;
    font-size: 10px;
    color: var(--term-amber);
    border: 1px solid var(--term-amber-edge);
    padding: 0 4px;
  }
  .mini-pill:first-child { margin-left: 0; }

  .empty-row { text-align: center; padding: 28px 12px !important; color: var(--term-text-4); }

  /* Drawer */
  .detail-row td.detail-cell { padding: 0; background: var(--term-surface-inset); border-bottom: 1px solid var(--term-border); }
  .drawer-shell {
    width: 100cqi;
    max-width: 100%;
    box-sizing: border-box;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    white-space: normal;
  }
  .drawer-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
  .drawer-title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-family: var(--term-font-mono); font-size: 12px; color: var(--term-text); }
  .drawer-links { display: flex; flex-wrap: wrap; gap: 6px; }
  .drawer-kpis {
    display: grid;
    grid-template-columns: 1.8fr repeat(3, minmax(0, 1fr));
    gap: 10px;
    font-family: var(--term-font-mono);
  }
  .drawer-kpis > div {
    border: 1px solid var(--term-border-faint);
    background: var(--term-surface);
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .drawer-kpis span { font-size: 10px; color: var(--term-text-3); letter-spacing: 0.08em; }
  .drawer-kpis strong { font-size: 12px; color: var(--term-text); overflow-wrap: anywhere; }
  .mono-full { font-size: 11px !important; color: var(--term-text-2) !important; }

  .sub-table-wrap { overflow-x: auto; border: 1px solid var(--term-border-faint); background: var(--term-surface); }
  .sub-table { width: 100%; border-collapse: collapse; font-family: var(--term-font-mono); font-size: 11.5px; }
  .sub-table th {
    text-align: left;
    padding: 7px 8px;
    font-size: 10.5px;
    color: var(--term-text-3);
    border-bottom: 1px solid var(--term-border);
    background: var(--term-surface-deep);
  }
  .sub-table td { padding: 6px 8px; border-bottom: 1px solid var(--term-border-faint); white-space: nowrap; }
  .sub-table th.num,
  .sub-table td.num { text-align: right; }

  .load-more-bar {
    display: flex;
    justify-content: center;
    gap: 10px;
    padding-top: 12px;
  }

  .standby-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    font-family: var(--term-font-mono);
    font-size: 11.5px;
    color: var(--term-text-2);
    border: 1px solid var(--term-border-faint);
    background: var(--term-surface-inset);
    padding: 9px 12px;
    margin-top: 12px;
  }

  .ref-tables-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
  }
  .ref-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }

  .method-block { padding: 14px 18px; }
  .method-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px 20px;
    margin-top: 10px;
  }
  .method-grid p { margin: 0; font-size: 13px; line-height: 1.55; color: var(--term-text-2); }
  .method-grid strong { color: var(--term-text); font-family: var(--term-font-mono); font-size: 11.5px; }
  .method-grid code {
    font-family: var(--term-font-mono);
    font-size: 11.5px;
    color: var(--term-accent);
    background: var(--term-border-faint);
    border: 1px solid var(--term-border);
    padding: 0 4px;
  }

  /* Semantic helpers */
  .accent, .ok { color: var(--term-accent); }
  .white-col { color: var(--term-text); font-weight: 700; }
  .amber, .warn { color: var(--term-amber); }
  .err { color: var(--term-error); }
  .info { color: var(--term-info); }
  .dim { color: var(--term-text-3); }
  .sep { color: var(--term-text-5); margin: 0 3px; }

  @media (max-width: 1180px) {
    .metric-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .metric-cell:nth-child(2) { border-right: none; }
    .metric-cell:nth-child(-n+2) { border-bottom: 1px solid var(--term-border); }
    .bd-grid.two,
    .bd-grid.three,
    .ref-tables-grid,
    .method-grid { grid-template-columns: 1fr; }
    .drawer-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 640px) {
    .bp-address { display: none; }
    .bp-suffix { display: inline; }
    .term-table tbody td.col-addr { padding-inline: 6px; }
    .bp-page { padding: 16px 12px 40px; }
    .page-title { font-size: 24px; }
    .block { padding: 16px 14px 18px; }
    .metric-cell { min-height: 0; }
    .stat-row { grid-template-columns: 1fr; }
    .source-list li { grid-template-columns: 10px minmax(0, 1fr); }
    .source-num { grid-column: 2; justify-content: start; text-align: left; }
    .size-row { grid-template-columns: minmax(0, 1fr) 82px minmax(0, 1fr); gap: 6px; }
    .size-row > :nth-child(4) { display: none; }
    .bar-val em { display: none; }
    .size-table { --pyr-reserve: 44px; }
    .meter-row { grid-template-columns: 104px minmax(0, 1fr) 84px; gap: 8px; }
    .metric-grid { grid-template-columns: 1fr; }
    .metric-cell { border-right: none; border-bottom: 1px solid var(--term-border); }
    .metric-cell:last-child { border-bottom: none; }
    .drawer-kpis { grid-template-columns: 1fr; }
  }
</style>
