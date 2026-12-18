<script>
  import './styles/explorer-mobile.css';
  import { onDestroy, onMount } from 'svelte';
  import { subscribeLiveStream } from './api/chain-stream.js';
  import { createVisiblePoll } from './utils/visible-poll.js';
  import { formatLocalDateTime, formatLocalTime } from './utils/datetime.js';
  import { fetchOperatorsBundle } from './operators/api.js';
  import {
    OPERATOR_BP_DUST_THRESHOLD_RUNE,
    OPERATOR_QUICK_FILTERS,
    OPERATOR_SCOPES,
    buildOperatorsModel,
    filterOperators,
    formatVoteResponseDuration,
    sortOperators
  } from './operators/model.js';

  const PREFS_STORAGE_KEY = 'boonetools-operators-prefs';
  const POLL_INTERVAL_MS = 60_000;
  const SSE_JITTER_MAX_MS = 1_500;
  const DEFAULT_PROPOSAL_PREVIEW = 10;

  let snapshot = null;
  let votesSummary = null;
  let consensusResponse = null;
  let legacyVotes = null;
  let leaderboard = null;
  let votesError = '';
  let loading = true;
  let refreshing = false;
  let error = '';
  let paused = false;
  let liveHeight = 0;
  let streamStatus = 'connecting';

  // Global view controls
  let scope = 'active';
  let currencyMode = 'rune';

  // Explorer state
  let explorerTab = 'operators';
  let quickFilter = 'all';
  let viewportWidth;
  let searchTerm = '';
  let sortField = 'scopedBondRune';
  let sortDirection = 'desc';
  let expandedOps = new Set();
  let drawerTabs = {};
  let expandedVoteLists = new Set();
  let copiedKey = '';
  let copiedTimer = null;
  let hoverTip = null;

  let liveStream = null;
  let refreshPoll = null;
  let sseRefreshTimer = null;
  let requestSeq = 0;
  let destroyed = false;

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
      if (parsed?.currencyMode === 'rune' || parsed?.currencyMode === 'usd') currencyMode = parsed.currencyMode;
    } catch {
      // Ignore malformed prefs.
    }
  }
  loadPrefs();

  function savePrefs() {
    writeStorage(PREFS_STORAGE_KEY, JSON.stringify({ scope, currencyMode }));
  }

  async function loadData({ silent = false, forceRefresh = false } = {}) {
    if (destroyed) return;
    const seq = ++requestSeq;
    if (!silent) loading = snapshot === null;
    refreshing = true;
    if (!silent) error = '';
    try {
      const bundle = await fetchOperatorsBundle({ forceRefresh });
      if (destroyed || seq !== requestSeq) return;
      if (bundle?.snapshot) {
        snapshot = bundle.snapshot;
        if (bundle.votesSummary) votesSummary = bundle.votesSummary;
        if (bundle.consensusResponse) consensusResponse = bundle.consensusResponse;
        if (bundle.legacyVotes) legacyVotes = bundle.legacyVotes;
        if (bundle.leaderboard) leaderboard = bundle.leaderboard;
        votesError = bundle.votesError || '';
        error = '';
      } else if (!snapshot) {
        error = 'Network snapshot response was empty';
      }
    } catch (err) {
      if (destroyed || seq !== requestSeq) return;
      if (!snapshot) error = err?.message || 'Failed to load THORChain operator data';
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
    savePrefs();
  }

  function setCurrency(next) {
    currencyMode = next;
    savePrefs();
  }

  function toggleExpandOp(address) {
    const next = new Set(expandedOps);
    if (next.has(address)) next.delete(address);
    else next.add(address);
    expandedOps = next;
  }

  function setDrawerTab(address, tab) {
    drawerTabs = { ...drawerTabs, [address]: tab };
  }

  function toggleAllVotes(address) {
    const next = new Set(expandedVoteLists);
    if (next.has(address)) next.delete(address);
    else next.add(address);
    expandedVoteLists = next;
  }

  function handleSort(field) {
    if (sortField === field) {
      sortDirection = sortDirection === 'desc' ? 'asc' : 'desc';
    } else {
      sortField = field;
      // Default to ascending (fastest / lowest / alphabetical) for response time, slash, and address.
      sortDirection = (field === 'operatorAddress' || field === 'voteAvgResponseMs' || field === 'avgSlashPerNode')
        ? 'asc'
        : 'desc';
    }
  }

  function sortArrow(field, activeField, dir) {
    if (field !== activeField) return '';
    return dir === 'asc' ? ' ▲' : ' ▼';
  }

  function clearFilters() {
    searchTerm = '';
    quickFilter = 'all';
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
      if (searchTerm || quickFilter !== 'all') {
        clearFilters();
      } else if (expandedOps.size > 0) {
        expandedOps = new Set();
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

  onMount(() => {
    loadData();
    refreshPoll = createVisiblePoll(() => {
      if (!paused) loadData({ silent: true, forceRefresh: true });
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
        if (!evt?.model || evt.model === 'status-live' || evt.model === 'node-votes' || evt.model === 'node-votes-summary:v1') {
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
    if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
    if (copiedTimer) clearTimeout(copiedTimer);
  });

  function showTooltip(event, tip) {
    if (!tip || typeof window === 'undefined') return;
    const rect = event.currentTarget?.getBoundingClientRect?.();
    if (!rect) return;
    const width = 330;
    const x = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const placeAbove = rect.bottom + 170 > window.innerHeight && rect.top > 170;
    const y = placeAbove ? rect.top - 8 : rect.bottom + 8;
    hoverTip = { ...tip, x, y, placeAbove };
  }

  function hideTooltip() {
    hoverTip = null;
  }

  function censorOperatorTooltip(op) {
    const flag = op?.censorFlag;
    if (!flag) return null;
    return {
      title: `CENSOR OPERATOR · .${op.shortOperator}`,
      tone: 'err',
      pill: '⚑ CENSOR',
      pillTone: 'censor',
      lines: [
        'Voted against permissionless THORChain.',
        flag.detail || `${flag.mimirKey}=1 vote on ${flag.date} (${flag.nodesVoted} node${flag.nodesVoted === 1 ? '' : 's'} at ${flag.timeUtc}).`
      ],
      footer: op.operatorAddress
    };
  }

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

  function formatNodeAge(ageDays) {
    if (!ageDays || ageDays <= 0) return '—';
    if (ageDays < 1) return `${Math.max(1, Math.round(ageDays * 24))}h`;
    return `${Math.round(ageDays)}d`;
  }

  function barWidth(value, scale) {
    if (!(scale > 0) || !(value > 0)) return '0%';
    return `${Math.min(100, (value / scale) * 100).toFixed(1)}%`;
  }

  function slashTone(op) {
    if (op.jailedCount > 0 || op.slashRatioToMedian >= 2) return 'err';
    if (op.slashRatioToMedian > 1.25) return 'amber';
    if (op.isLowSlash) return 'ok';
    return '';
  }

  function voteTone(ms) {
    if (ms === null || ms === undefined) return 'dim';
    if (ms <= 24 * 3_600_000) return 'ok';
    if (ms >= 72 * 3_600_000) return 'amber';
    return '';
  }

  function ownBondTone(pct) {
    if (pct >= 50) return 'ok';
    if (pct >= 5) return 'amber';
    if (pct < 0.1) return 'dim';
    return '';
  }

  function subtypeLabel(subtype) {
    if (subtype === 'upgrade') return 'UPGRADE';
    if (subtype === 'version') return 'VERSION';
    if (subtype === 'adr') return 'ADR';
    return 'ECO MIMIR';
  }

  function subtypeBadgeClass(subtype) {
    if (subtype === 'upgrade') return 'tag info';
    if (subtype === 'version') return 'tag rb';
    if (subtype === 'adr') return 'tag amber';
    return 'tag ok';
  }

  function voteBreakdownTooltip(op) {
    if (!op.eligibleProposalCount) {
      return op.trackedProposalCount > 0
        ? `No eligible 2/3-consensus votes or version updates observed in the 6m window`
        : '2/3-consensus vote & version history unavailable';
    }
    const parts = [
      `Avg: ${formatVoteResponseDuration(op.voteAvgResponseMs)} · Median: ${formatVoteResponseDuration(op.voteMedianResponseMs)}`,
      `Eligible 2/3 votes & version updates while active: ${op.votedProposalCount} done, ${op.missedProposalCount} missed of ${op.eligibleProposalCount} (${op.voteParticipationPct.toFixed(0)}%)`
    ];
    if (op.missedProposalCount > 0 && op.voteVotedOnlyAvgMs !== null) {
      parts.push(`Responded-only avg: ${formatVoteResponseDuration(op.voteVotedOnlyAvgMs)} (missed items count until passed / 2/3 adopted, or uncapped if never reached)`);
    }
    const sub = op.voteBySubtype;
    if ((sub.upgrade.eligible ?? sub.upgrade.count) > 0) {
      parts.push(`Upgrades (${sub.upgrade.count}/${sub.upgrade.eligible ?? sub.upgrade.count}): avg ${formatVoteResponseDuration(sub.upgrade.avg_ms)}`);
    }
    if ((sub.version?.eligible ?? sub.version?.count ?? 0) > 0) {
      parts.push(`Versions (${sub.version.count}/${sub.version.eligible ?? sub.version.count}): avg ${formatVoteResponseDuration(sub.version.avg_ms)}`);
    }
    if ((sub.adr.eligible ?? sub.adr.count) > 0) {
      parts.push(`ADRs (${sub.adr.count}/${sub.adr.eligible ?? sub.adr.count}): avg ${formatVoteResponseDuration(sub.adr.avg_ms)}`);
    }
    if ((sub.economic.eligible ?? sub.economic.count) > 0) {
      parts.push(`Eco Mimirs (${sub.economic.count}/${sub.economic.eligible ?? sub.economic.count}): avg ${formatVoteResponseDuration(sub.economic.avg_ms)}`);
    }
    return parts.join('\n');
  }

  $: model = snapshot
    ? buildOperatorsModel(snapshot, { scope, votesSummary, consensusResponse, legacyVotes, leaderboard, liveHeight })
    : null;

  $: scopeLabel = scope === 'all' ? 'All Bonded' : 'Active';

  $: filteredOperators = model
    ? sortOperators(
      filterOperators(model.operators, { quickFilter, search: searchTerm }),
      sortField,
      sortDirection
    )
    : [];

  $: fleetScale = model ? Math.max(0, ...model.breakdown.fleetCohorts.map((c) => c.operatorCount)) : 0;
  $: ownBondScale = model ? Math.max(0, ...model.breakdown.ownBondTiers.map((t) => t.operatorCount)) : 0;
  $: slashScale = model ? Math.max(0, ...model.breakdown.slashTiers.map((t) => t.operatorCount)) : 0;
  $: voteSpeedScale = model ? Math.max(0, ...model.breakdown.voteSpeedTiers.map((t) => t.operatorCount)) : 0;
</script>

<svelte:window bind:innerWidth={viewportWidth} on:keydown={handleKeydown} />

<svelte:head>
  <title>Operators - BOONE Tools</title>
  <meta
    name="description"
    content="Compare THORChain node operators by fleet size, bond providers, total vs. own operator bond, slash points, and 2/3-consensus governance vote response time."
  />
</svelte:head>

<div class="op-page explorer-page">
  <!-- Command-Line Header -->
  <header class="cmd-head">
    <div class="cmd-left">
      <span class="cmd-prompt">$</span>
      <span class="cmd-verb">operators</span>
      <span class="cmd-args">--network thorchain --scope {scope} --source thornode-core+votes</span>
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
        THORCHAIN <span class="accent">OPERATORS</span><span class="cursor">_</span>
      </h1>
      <p class="page-lede">Who runs the validators: fleet size, bond, fees, slash points and vote response.</p>
      {#if model}
        <span class="ticker-chip">
          RUNE <strong class="amber">${model.runePriceUsd > 0 ? model.runePriceUsd.toFixed(4) : '—'}</strong>
        </span>
        <span class="ticker-chip" title="Gini coefficient of operator fleet bond sizes (0 = uniform, 1 = single operator)">
          OP GINI <strong>{model.summary.opBondGini.toFixed(3)}</strong>
        </span>
        <span class="ticker-chip" title="Fewest operators controlling ≥2/3 of scoped validator slots">
          2/3 SLOTS <strong class="accent">{model.summary.opsFor667Slots} OPS</strong>
        </span>
        {#if model.summary.trackedProposalCount > 0}
          <span class="ticker-chip" title="{model.summary.voteBreakdown.upgrade} upgrades · {model.summary.voteBreakdown.version} versions · {model.summary.voteBreakdown.adr} ADRs · {model.summary.voteBreakdown.economic} economic Mimirs (6m window)">
            2/3 VOTES + VER <strong>{model.summary.trackedProposalCount}</strong>
          </span>
        {/if}
      {/if}
    </div>

    <div class="title-switches">
      <div class="seg-group" role="group" aria-label="Node scope">
        {#each OPERATOR_SCOPES as item}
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
      <span>LOADING THORCHAIN NODE OPERATORS &amp; 2/3 VOTE TELEMETRY…</span>
    </div>
  {:else if model}
    {#if model.stale}
      <div class="alert warn">
        <span class="alert-tag">WRN</span>
        <span class="alert-msg">Core snapshot flagged stale — displaying last authoritative validator state.</span>
      </div>
    {/if}
    {#if !model.votesAvailable && votesError}
      <div class="alert warn">
        <span class="alert-tag">WRN</span>
        <span class="alert-msg">2/3-consensus vote telemetry temporarily unavailable ({votesError}); showing live bond &amp; slash metrics.</span>
      </div>
    {/if}

    <!-- 4-Up Flush Metric Grid -->
    <section class="metric-grid" aria-label="Node operators executive summary">
      <div class="metric-cell">
        <div class="metric-head">
          <span class="metric-idx">01</span>
          <span class="metric-label">NODE OPERATORS</span>
        </div>
        <div class="metric-value">
          {model.summary.operatorCount.toLocaleString('en-US')}
        </div>
        <div class="metric-sub">
          {model.summary.multiNodeOpCount} multi-node ({model.summary.multiNodeSlotCount} nodes)
          <span class="sep">·</span>
          {model.summary.soloOpCount} solo
        </div>
      </div>

      <div class="metric-cell">
        <div class="metric-head">
          <span class="metric-idx">02</span>
          <span class="metric-label">{scope === 'all' ? 'TOTAL' : 'ACTIVE'} BOND / OWN</span>
        </div>
        <div class="metric-value">
          <span class="accent">{formatMoneyCompact(model.summary.totalBondRune, model.summary.totalBondUsd, currencyMode)}</span>
        </div>
        <div class="metric-sub">
          Own {formatCompact(model.summary.totalOwnBondRune)} ({model.summary.ownBondPct.toFixed(1)}%)
          <span class="sep">·</span>
          W-Avg Fee {model.summary.wAvgFeePct.toFixed(1)}%
        </div>
      </div>

      <div class="metric-cell">
        <div class="metric-head">
          <span class="metric-idx">03</span>
          <span class="metric-label">SLASH PTS (MED / NODE)</span>
        </div>
        <div class="metric-value">
          {formatWhole(model.summary.medianSlashPerNode)}
        </div>
        <div class="metric-sub">
          Total {formatCompact(model.summary.totalSlashPoints, 1)}
          <span class="sep">·</span>
          Mean {formatWhole(model.summary.meanSlashPerNode)} / node
        </div>
      </div>

      <div class="metric-cell">
        <div class="metric-head">
          <span class="metric-idx">04</span>
          <span class="metric-label">2/3 VOTE RESPONSE</span>
        </div>
        <div class="metric-value">
          <span class={voteTone(model.summary.medianVoteAvgMs)}>
            {model.votesAvailable ? formatVoteResponseDuration(model.summary.medianVoteAvgMs) : '—'}
          </span>
        </div>
        <div class="metric-sub">
          {#if model.votesAvailable}
            Med {formatVoteResponseDuration(model.summary.medianVoteMedMs)}
            <span class="sep">·</span>
            {model.summary.trackedProposalCount} proposals ({model.summary.votingOperatorCount} ops)
          {:else}
            Vote history warming
          {/if}
        </div>
      </div>
    </section>

    <!-- Main Matrix & Breakdown Block -->
    <section class="block explorer-block" aria-label="Node operators directory and breakdown">
      <div class="toolbar-top">
        <div class="tab-strip" role="tablist" aria-label="Operator views">
          <button
            type="button"
            role="tab"
            aria-selected={explorerTab === 'operators'}
            class="tab-btn"
            class:active={explorerTab === 'operators'}
            on:click={() => { explorerTab = 'operators'; }}
          >
            OPERATORS <span class="tab-count">{model.operators.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={explorerTab === 'breakdown'}
            class="tab-btn"
            class:active={explorerTab === 'breakdown'}
            on:click={() => { explorerTab = 'breakdown'; }}
          >
            BREAKDOWN
          </button>
        </div>

        {#if explorerTab === 'operators'}
          <div class="search-wrap">
            <span class="search-prefix">/</span>
            <input
              type="search"
              bind:value={searchTerm}
              placeholder={viewportWidth <= 700
                ? 'Find an operator…'
                : 'Search operator, node, BP, version…'}
              title="Search operator, node, BP, version"
              aria-label="Filter operators table"
            />
            {#if searchTerm || quickFilter !== 'all'}
              <button type="button" class="clear-btn" on:click={clearFilters} title="Clear filters (Esc)">×</button>
            {/if}
          </div>
        {/if}
      </div>

      <!-- TAB 1: OPERATORS MATRIX -->
      {#if explorerTab === 'operators'}
        <div class="toolbar-filters">
          <div class="filter-pills">
            {#each OPERATOR_QUICK_FILTERS as f}
              <button
                type="button"
                class="filter-pill"
                class:active={quickFilter === f.id}
                on:click={() => { quickFilter = f.id; }}
              >
                {f.label}
              </button>
            {/each}
          </div>
          <span class="row-counter">
            {filteredOperators.length} / {model.operators.length} OPERATORS ({model.summary.nodeCount} {scope === 'all' ? 'BONDED' : 'ACTIVE'} NODES)
          </span>
        </div>

        <div class="table-scroll">
          <table class="term-table">
            <thead>
              <tr>
                <th class="col-num">#</th>
                <th class="sortable" on:click={() => handleSort('operatorAddress')}>
                  OPERATOR{sortArrow('operatorAddress', sortField, sortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleSort('scopedNodeCount')}>
                  NODES{sortArrow('scopedNodeCount', sortField, sortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleSort('uniqueBpCount')} title="Unique bond provider addresses across scoped nodes (operator always counted; external dust < {OPERATOR_BP_DUST_THRESHOLD_RUNE} RUNE excluded)">
                  BPs{sortArrow('uniqueBpCount', sortField, sortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleSort('scopedBondRune')}>
                  {scope === 'all' ? 'TOTAL' : 'ACTIVE'} BOND ({currencyMode.toUpperCase()}){sortArrow('scopedBondRune', sortField, sortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleSort('ownBondRune')} title="RUNE bonded directly by the operator's own address on its nodes">
                  OWN BOND ({currencyMode.toUpperCase()}){sortArrow('ownBondRune', sortField, sortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleSort('wAvgFeePct')}>
                  FEE{sortArrow('wAvgFeePct', sortField, sortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleSort('avgSlashPerNode')} title="Average current slash points per scoped node (hover for fleet total and 10-churn avg)">
                  SLASH PTS{sortArrow('avgSlashPerNode', sortField, sortDirection)}
                </th>
                <th class="num sortable" on:click={() => handleSort('voteAvgResponseMs')} title="Average response delay across eligible 2/3-consensus votes (economic Mimirs, ADRs, scheduled upgrades) and rolling network version updates. Missed items while active count against the average.">
                  2/3 VOTE RESP.{sortArrow('voteAvgResponseMs', sortField, sortDirection)}
                </th>
              </tr>
            </thead>
            <tbody>
              {#if filteredOperators.length === 0}
                <tr>
                  <td colspan="9" class="empty-row">No node operators match the current filter criteria.</td>
                </tr>
              {:else}
                {#each filteredOperators as op, idx (op.operatorAddress)}
                  {@const isExpanded = expandedOps.has(op.operatorAddress)}
                  {@const activeDrawerTab = drawerTabs[op.operatorAddress] || 'nodes'}
                  {@const showAllProposals = expandedVoteLists.has(op.operatorAddress)}
                  {@const visibleProposals = showAllProposals ? op.voteProposals : op.voteProposals.slice(0, DEFAULT_PROPOSAL_PREVIEW)}
                  <tr
                    class="op-row"
                    class:expanded={isExpanded}
                    class:has-alert={op.jailedCount > 0 || Boolean(op.censorFlag)}
                    on:click={() => toggleExpandOp(op.operatorAddress)}
                  >
                    <td class="col-num dim">{idx + 1}</td>
                    <td class="col-op">
                      <div class="op-main">
                        <span class="chev">{isExpanded ? '▾' : '▸'}</span>
                        <a
                          class="addr-link op-short"
                          href="https://thorchain.net/address/{op.operatorAddress}"
                          target="_blank"
                          rel="noopener noreferrer"
                          title="Open {op.operatorAddress} on thorchain.net"
                          on:click|stopPropagation
                        >
                          .{op.shortOperator}
                        </a>
                        <button
                          type="button"
                          class="copy-mini"
                          title="Copy operator address"
                          on:click|stopPropagation={() => copyText(op.operatorAddress, `op:${op.operatorAddress}`)}
                        >
                          {copiedKey === `op:${op.operatorAddress}` ? '✓' : '⧉'}
                        </button>
                        {#if op.runebondName}
                          <span
                            class="op-rb-name"
                            title="RUNEBond operator name: {op.runebondName}"
                          >{op.runebondName}</span>
                        {/if}
                      </div>
                      {#if op.censorFlag || op.jailedCount > 0 || op.leavingCount > 0 || op.isHighFeeFleet || op.hasBrune || op.hasRunebond}
                        <div class="op-tags">
                          {#if op.censorFlag}
                            <span
                              role="note"
                              class="tag censor-flag"
                              aria-label={op.censorFlag.tooltip}
                              on:mouseenter={(e) => showTooltip(e, censorOperatorTooltip(op))}
                              on:mouseleave={hideTooltip}
                            >⚑ CENSOR</span>
                          {/if}
                          {#if op.jailedCount > 0}
                            <span class="tag err" title="{op.jailedCount} jailed node(s)">JAILED</span>
                          {/if}
                          {#if op.leavingCount > 0}
                            <span class="tag amber" title="{op.leavingCount} node(s) leaving">LEAVING</span>
                          {/if}
                          {#if op.isHighFeeFleet}
                            <span class="tag warn" title="All scoped nodes set ≥99.99% operator fee">100% FEE</span>
                          {/if}
                          {#if op.hasBrune}
                            <span class="tag info" title="Hosts {formatWhole(op.bruneBondRune)} RUNE from rujira-brune">bRUNE</span>
                          {/if}
                          {#if op.hasRunebond}
                            <span
                              class="tag rb"
                              title="{op.runebondNodeCount} {scope === 'all' ? 'bonded' : 'active'} node{op.runebondNodeCount === 1 ? '' : 's'} listed on RUNEBond{op.runebondCapacityRune > 0 ? ` · ${formatWhole(op.runebondCapacityRune)} RUNE cap` : ''}"
                            >
                              RUNEBOND
                            </span>
                          {/if}
                        </div>
                      {/if}
                    </td>

                    <td class="num" title="{op.activeNodeCount} active · {op.standbyNodeCount} standby ({op.readyStandbyNodeCount} ready) · {op.otherNodeCount} other">
                      <div class="cell-primary">{op.scopedNodeCount}</div>
                      {#if scope === 'active' && op.standbyNodeCount > 0}
                        <div class="cell-sub dim">+{op.standbyNodeCount} stby</div>
                      {:else if scope === 'all' && op.standbyNodeCount > 0}
                        <div class="cell-sub dim">{op.activeNodeCount}A · {op.standbyNodeCount}S</div>
                      {/if}
                    </td>

                    <td
                      class="num"
                      title="{op.uniqueBpCount} unique BPs ({op.uniqueExternalBpCount} external + operator) · {op.totalFundedPositions} positions{op.uniqueDustBpCount > 0 ? ` · ${op.uniqueDustBpCount} dust (<${OPERATOR_BP_DUST_THRESHOLD_RUNE} RUNE) excluded` : ''}{op.whitelistedZeroCount > 0 ? ` · ${op.whitelistedZeroCount} whitelisted (0 bond)` : ''}"
                    >
                      <div class="cell-primary">{op.uniqueBpCount}</div>
                      {#if op.scopedNodeCount > 1 && op.totalFundedPositions !== op.uniqueBpCount}
                        <div class="cell-sub dim">{op.totalFundedPositions} pos</div>
                      {:else if op.whitelistedZeroCount > 0}
                        <div class="cell-sub dim">+{op.whitelistedZeroCount} wl</div>
                      {/if}
                    </td>

                    <td class="num white-col" title="{formatPreciseRune(op.scopedBondRune)} RUNE ({formatCompactUsd(op.scopedBondUsd)}) · {op.sharePct.toFixed(2)}% of {scopeLabel.toLowerCase()} bond">
                      <div class="cell-primary">{formatMoney(op.scopedBondRune, op.scopedBondUsd, currencyMode)}</div>
                      <div class="cell-sub dim">{op.sharePct.toFixed(2)}% share</div>
                    </td>

                    <td
                      class="num"
                      title="Operator own bond on its nodes: {formatPreciseRune(op.ownBondRune)} RUNE ({formatCompactUsd(op.ownBondUsd)}, {op.ownBondPct.toFixed(2)}%){op.crossOpBondRune > 0 ? `\nAlso bonds ${formatWhole(op.crossOpBondRune)} RUNE to other operators' nodes` : ''}"
                    >
                      <div class="cell-primary {ownBondTone(op.ownBondPct)}">
                        {op.ownBondRune > 0 ? formatMoney(op.ownBondRune, op.ownBondUsd, currencyMode) : '0'}
                      </div>
                      <div class="cell-sub {ownBondTone(op.ownBondPct)}">
                        {op.ownBondPct < 0.05 && op.ownBondRune > 0 ? '<0.1%' : `${op.ownBondPct.toFixed(1)}%`}
                      </div>
                    </td>

                    <td class="num" class:amber={op.wAvgFeePct >= 20} class:warn={op.wAvgFeePct >= 99}>
                      {op.wAvgFeePct.toFixed(2)}%
                    </td>

                    <td
                      class="num"
                      title="Avg slash / node: {formatWhole(op.avgSlashPerNode)} · Fleet total: {formatWhole(op.totalSlashPoints)} · Range: {formatWhole(op.minNodeSlashPoints)}–{formatWhole(op.maxNodeSlashPoints)}{op.leaderboardAvgPerChurn !== null ? `\n10-churn avg / churn: ${formatWhole(op.leaderboardAvgPerChurn)}` : ''}"
                    >
                      <div class="cell-primary {slashTone(op)}">{formatWhole(op.avgSlashPerNode)}</div>
                      {#if op.scopedNodeCount > 1}
                        <div class="cell-sub dim">{formatCompact(op.totalSlashPoints, 1)} tot</div>
                      {:else if op.leaderboardAvgPerChurn !== null}
                        <div class="cell-sub dim">10c {formatCompact(op.leaderboardAvgPerChurn, 1)}</div>
                      {/if}
                    </td>

                    <td class="num" title={voteBreakdownTooltip(op)}>
                      {#if op.voteAvgResponseMs !== null}
                        <div class="cell-primary {voteTone(op.voteAvgResponseMs)}">
                          {formatVoteResponseDuration(op.voteAvgResponseMs)}
                        </div>
                        <div class="cell-sub dim">
                          med {formatVoteResponseDuration(op.voteMedianResponseMs)} · {op.votedProposalCount}/{op.eligibleProposalCount}
                        </div>
                      {:else}
                        <div class="cell-primary dim">—</div>
                        <div class="cell-sub dim">
                          {op.trackedProposalCount > 0 ? `0/${op.eligibleProposalCount}` : 'n/a'}
                        </div>
                      {/if}
                    </td>
                  </tr>

                  {#if isExpanded}
                    <tr class="detail-row">
                      <td colspan="9" class="detail-cell">
                        <div class="drawer-shell">
                          <div class="drawer-header">
                            <div class="drawer-title">
                              <span class="marker">▌</span>
                              <strong>OPERATOR INSPECTOR · {op.midOperator}</strong>
                              {#if op.censorFlag}
                                <span
                                  role="note"
                                  class="tag censor-flag"
                                  aria-label={op.censorFlag.tooltip}
                                  on:mouseenter={(e) => showTooltip(e, censorOperatorTooltip(op))}
                                  on:mouseleave={hideTooltip}
                                >⚑ CENSOR</span>
                              {/if}
                              <span class="tag ok">{op.scopedNodeCount} {scope === 'all' ? 'BONDED' : 'ACTIVE'} {op.scopedNodeCount === 1 ? 'NODE' : 'NODES'}</span>
                              {#if op.standbyNodeCount > 0}
                                <span class="tag dim">{op.standbyNodeCount} STANDBY</span>
                              {/if}
                            </div>
                            <div class="drawer-links">
                              <a class="bracket-link" href="/vote-tracker?key={encodeURIComponent(op.operatorAddress)}">
                                [V] vote tracker
                              </a>
                              <a class="bracket-link" href="/thorfolio?addresses={encodeURIComponent(op.operatorAddress)}">
                                [T] thorfolio
                              </a>
                              <a class="bracket-link" href="https://thorchain.net/address/{op.operatorAddress}" target="_blank" rel="noopener noreferrer">
                                [↗] thorchain.net
                              </a>
                              <a class="bracket-link" href="https://runescan.io/address/{op.operatorAddress}" target="_blank" rel="noopener noreferrer">
                                [↗] runescan
                              </a>
                              <button type="button" class="bracket-btn" on:click={() => toggleExpandOp(op.operatorAddress)}>
                                <span class="b-char">[</span><span class="b-key">×</span><span class="b-char">]</span> close
                              </button>
                            </div>
                          </div>

                          <div class="drawer-kpis">
                            <div>
                              <span>FULL OPERATOR ADDRESS</span>
                              <strong class="mono-full">{op.operatorAddress}</strong>
                            </div>
                            <div>
                              <span>BOND / OWN BOND</span>
                              <strong class="accent">
                                {formatWhole(op.scopedBondRune)} RUNE
                                <span class="dim">({formatWhole(op.ownBondRune)} own · {op.ownBondPct.toFixed(1)}%)</span>
                              </strong>
                            </div>
                            <div>
                              <span>SLASH &amp; 10-CHURN AVG</span>
                              <strong class={slashTone(op)}>
                                {formatWhole(op.avgSlashPerNode)} / node
                                <span class="dim">
                                  ({formatWhole(op.totalSlashPoints)} tot{op.leaderboardAvgPerChurn !== null ? ` · 10c ${formatWhole(op.leaderboardAvgPerChurn)}` : ''})
                                </span>
                              </strong>
                            </div>
                            <div>
                              <span>2/3 CONSENSUS VOTES (ELIGIBLE)</span>
                              <strong class={voteTone(op.voteAvgResponseMs)}>
                                {op.voteAvgResponseMs !== null
                                  ? `${formatVoteResponseDuration(op.voteAvgResponseMs)} avg · ${formatVoteResponseDuration(op.voteMedianResponseMs)} med`
                                  : 'No eligible votes'}
                                <span class="dim">({op.votedProposalCount}/{op.eligibleProposalCount}{op.missedProposalCount > 0 ? ` · ${op.missedProposalCount} missed` : ''})</span>
                              </strong>
                            </div>
                          </div>

                          <!-- Drawer sub-tabs: Fleet Nodes, 2/3 Consensus Votes, Current-Churn Op Mimirs -->
                          <div class="drawer-subtabs" role="tablist" aria-label="Operator details">
                            <button
                              type="button"
                              role="tab"
                              aria-selected={activeDrawerTab === 'nodes'}
                              class="tab-btn"
                              class:active={activeDrawerTab === 'nodes'}
                              on:click={() => setDrawerTab(op.operatorAddress, 'nodes')}
                            >
                              FLEET NODES <span class="tab-count">{op.nodes.length}</span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={activeDrawerTab === 'votes'}
                              class="tab-btn"
                              class:active={activeDrawerTab === 'votes'}
                              on:click={() => setDrawerTab(op.operatorAddress, 'votes')}
                            >
                              2/3 CONSENSUS VOTES <span class="tab-count">{op.votedProposalCount}/{op.eligibleProposalCount}</span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={activeDrawerTab === 'operational'}
                              class="tab-btn"
                              class:active={activeDrawerTab === 'operational'}
                              on:click={() => setDrawerTab(op.operatorAddress, 'operational')}
                              title="Active operational Mimir votes cast by this operator's nodes in the current churn (purged automatically on each churn)"
                            >
                              OP MIMIRS <span class="tab-count">{op.operationalVoteKeyCount}</span>
                            </button>
                            {#if activeDrawerTab === 'operational'}
                              <div class="subtype-pills">
                                {#if model.lastChurnHeight > 0}
                                  <span class="mini-stat">CHURN <strong>#{formatWhole(model.lastChurnHeight)}</strong></span>
                                {/if}
                                <span class="mini-stat">ACTIVE KEYS: <strong>{op.operationalVoteKeyCount}</strong></span>
                                <span class="mini-stat">NODE VOTES: <strong>{op.operationalVoteNodeCount}</strong></span>
                                <span class="mini-stat">RESETS ON CHURN</span>
                              </div>
                            {:else if op.eligibleProposalCount > 0}
                              <div class="subtype-pills">
                                <span class="mini-stat">UPGRADES: <strong>{formatVoteResponseDuration(op.voteBySubtype.upgrade.avg_ms)}</strong> ({op.voteBySubtype.upgrade.count}/{op.voteBySubtype.upgrade.eligible ?? op.voteBySubtype.upgrade.count})</span>
                                {#if (op.voteBySubtype.version?.eligible ?? op.voteBySubtype.version?.count ?? 0) > 0}
                                  <span class="mini-stat">VERSIONS: <strong>{formatVoteResponseDuration(op.voteBySubtype.version.avg_ms)}</strong> ({op.voteBySubtype.version.count}/{op.voteBySubtype.version.eligible ?? op.voteBySubtype.version.count})</span>
                                {/if}
                                <span class="mini-stat">ADRs: <strong>{formatVoteResponseDuration(op.voteBySubtype.adr.avg_ms)}</strong> ({op.voteBySubtype.adr.count}/{op.voteBySubtype.adr.eligible ?? op.voteBySubtype.adr.count})</span>
                                <span class="mini-stat">ECO MIMIRS: <strong>{formatVoteResponseDuration(op.voteBySubtype.economic.avg_ms)}</strong> ({op.voteBySubtype.economic.count}/{op.voteBySubtype.economic.eligible ?? op.voteBySubtype.economic.count})</span>
                              </div>
                            {/if}
                          </div>

                          {#if activeDrawerTab === 'nodes'}
                            <div class="sub-table-wrap">
                              <table class="sub-table">
                                <thead>
                                  <tr>
                                    <th>NODE</th>
                                    <th>STATUS</th>
                                    <th>VERSION</th>
                                    <th class="num">AGE</th>
                                    <th class="num">TOTAL BOND</th>
                                    <th class="num">OWN BOND</th>
                                    <th class="num">BPs</th>
                                    <th class="num">FEE</th>
                                    <th class="num">SLASH PTS</th>
                                    <th class="num">10C AVG</th>
                                    <th class="num">2/3 VOTES</th>
                                    <th class="num">AVG RESP.</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {#each op.nodes as n (n.nodeAddress)}
                                    <tr>
                                      <td>
                                        <a class="addr-link" href="https://thorchain.net/node/{n.nodeAddress}" target="_blank" rel="noopener noreferrer">
                                          .{n.shortNode}
                                        </a>
                                        {#if n.runebond?.name}
                                          <span class="node-rb-name" title="RUNEBond node name: {n.runebond.name}">{n.runebond.name}</span>
                                        {/if}
                                        {#if n.isJailed}<span class="tag err">JAILED</span>{/if}
                                        {#if n.isLeaving}<span class="tag amber">LEAVE</span>{/if}
                                        {#if n.runebond?.available}
                                          <a
                                            class="tag rb tag-link"
                                            href={n.runebond.url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            title="Open .{n.shortNode} on RUNEBond{n.runebond.capacityRune > 0 ? ` · Cap ${formatWhole(n.runebond.capacityRune)} RUNE` : ''}"
                                          >
                                            RUNEBOND ↗
                                          </a>
                                        {/if}
                                      </td>
                                      <td>
                                        <span class="tag" class:ok={n.isActive} class:amber={n.isReadyStandby} class:dim={!n.isActive && !n.isReadyStandby}>
                                          {n.status.toUpperCase()}
                                        </span>
                                      </td>
                                      <td class:amber={n.isOutdated}>{n.version}</td>
                                      <td
                                        class="num dim"
                                        title={n.activeBlockHeight > 0 ? `Active since block #${n.activeBlockHeight.toLocaleString('en-US')}` : 'Not active'}
                                      >
                                        {formatNodeAge(n.ageDays)}
                                      </td>
                                      <td class="num white-col">{formatWhole(n.totalBondRune)}</td>
                                      <td class="num {ownBondTone(n.ownBondPct)}">
                                        {formatWhole(n.ownBondRune)} <span class="dim">({n.ownBondPct.toFixed(1)}%)</span>
                                      </td>
                                      <td
                                        class="num"
                                        title="{n.fundedBpCount} BPs (operator always counted; external ≥ {OPERATOR_BP_DUST_THRESHOLD_RUNE} RUNE){n.dustBpCount > 0 ? ` · ${n.dustBpCount} dust excluded` : ''}{n.whitelistedZeroCount > 0 ? ` · ${n.whitelistedZeroCount} whitelisted (0 bond)` : ''}"
                                      >{n.fundedBpCount}</td>
                                      <td class="num" class:amber={n.feePct >= 20}>{n.feePct.toFixed(2)}%</td>
                                      <td class="num">{formatWhole(n.slashPoints)}</td>
                                      <td class="num dim">{n.leaderboardAvgPerChurn !== null ? formatWhole(n.leaderboardAvgPerChurn) : '—'}</td>
                                      <td class="num dim">{n.votedProposals}/{n.eligibleProposals}</td>
                                      <td class="num {voteTone(n.voteAvgResponseMs)}">{formatVoteResponseDuration(n.voteAvgResponseMs)}</td>
                                    </tr>
                                  {/each}
                                </tbody>
                              </table>
                            </div>
                          {:else if activeDrawerTab === 'operational'}
                            <div class="sub-table-wrap">
                              <table class="sub-table">
                                <thead>
                                  <tr>
                                    <th>MIMIR KEY</th>
                                    <th class="num">VOTE</th>
                                    <th>OP NODES</th>
                                    <th class="num">NETWORK TALLY</th>
                                    <th class="num">ACTIVE VALUE</th>
                                    <th>STATUS</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {#if !model.operationalVotesAvailable}
                                    <tr>
                                      <td colspan="6" class="empty-row">Live operational Mimir vote state is currently unavailable.</td>
                                    </tr>
                                  {:else if op.operationalVotes.length === 0}
                                    <tr>
                                      <td colspan="6" class="empty-row">No active operational Mimir votes for this operator in the current churn.</td>
                                    </tr>
                                  {:else}
                                    {#each op.operationalVotes as ov (ov.id)}
                                      <tr>
                                        <td>
                                          <a class="addr-link" href="/vote-tracker?key={encodeURIComponent(ov.mimirKey)}">
                                            {ov.mimirKey}
                                          </a>
                                          {#if ov.isSplit}
                                            <span class="tag amber" title="This operator has active nodes voting different values on {ov.mimirKey}">SPLIT</span>
                                          {/if}
                                        </td>
                                        <td class="num">
                                          <strong class={ov.isActiveValue ? 'accent' : 'amber'}>{ov.voteValue}</strong>
                                        </td>
                                        <td class="op-nodes-cell">
                                          <span class="accent">{ov.opNodeCount}</span><span class="dim">/{op.activeNodeCount || op.totalNodeCount}</span>
                                          <span class="op-node-chips">
                                            {#each ov.opNodes as vn, idx (vn.nodeAddress)}
                                              {#if idx > 0}<span class="dim op-node-sep">,</span>{/if}<a
                                                class="addr-link dim-link"
                                                href="https://thorchain.net/node/{vn.nodeAddress}"
                                                target="_blank"
                                                rel="noopener noreferrer"
                                              >.{vn.shortNode}</a>
                                            {/each}
                                          </span>
                                        </td>
                                        <td class="num">
                                          <span class={ov.networkCount >= ov.threshold ? 'accent' : 'dim'}>{ov.networkCount}</span>
                                          <span class="dim">/ {ov.threshold}</span>
                                        </td>
                                        <td class="num dim">{ov.currentValue !== null ? ov.currentValue : '—'}</td>
                                        <td>
                                          {#if ov.isActiveValue}
                                            <span class="tag ok" title="Matches current active network Mimir value">ACTIVE</span>
                                          {:else if ov.networkCount >= ov.threshold}
                                            <span class="tag amber" title="Meets operational threshold ({ov.networkCount}/{ov.threshold}) but differs from current active value">MET</span>
                                          {:else}
                                            <span class="tag dim" title="{ov.votesToConsensus} more active validator vote{ov.votesToConsensus === 1 ? '' : 's'} needed to reach threshold ({ov.threshold})">{ov.votesToConsensus} NEEDED</span>
                                          {/if}
                                        </td>
                                      </tr>
                                    {/each}
                                  {/if}
                                </tbody>
                              </table>
                            </div>
                          {:else}
                            <div class="sub-table-wrap">
                              <table class="sub-table">
                                <thead>
                                  <tr>
                                    <th>PROPOSAL</th>
                                    <th>TYPE</th>
                                    <th>OUTCOME</th>
                                    <th class="num" title="Operator nodes that voted out of nodes active when this proposal launched">NODES VOTED</th>
                                    <th class="num">RESPONSE DELAY</th>
                                    <th>FIRST OPERATOR VOTE</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {#if visibleProposals.length === 0}
                                    <tr>
                                      <td colspan="6" class="empty-row">No tracked 2/3-consensus proposals available in the current window.</td>
                                    </tr>
                                  {:else}
                                    {#each visibleProposals as p (p.id)}
                                      <tr>
                                        <td>
                                          {#if p.subtype === 'version'}
                                            <a class="addr-link" href="/nodes">
                                              {p.label}
                                            </a>
                                          {:else}
                                            <a class="addr-link" href="/vote-tracker?key={encodeURIComponent(p.key)}">
                                              {p.label}
                                            </a>
                                          {/if}
                                        </td>
                                        <td><span class={subtypeBadgeClass(p.subtype)}>{subtypeLabel(p.subtype)}</span></td>
                                        <td>
                                          <span class="tag" class:ok={p.passed} class:dim={!p.passed}>
                                            {p.subtype === 'version' ? (p.passed ? 'ADOPTED' : 'ROLLING') : (p.passed ? 'PASSED' : 'OPEN')}
                                          </span>
                                        </td>
                                        <td class="num">
                                          {#if p.voted}
                                            <span class="accent">{p.nodesVoted}</span> <span class="dim">/ {p.nodesEligible}</span>
                                          {:else if p.nodesEligible > 0}
                                            <span class="dim">0 / {p.nodesEligible}</span>
                                          {:else}
                                            <span class="dim">—</span>
                                          {/if}
                                        </td>
                                        <td class="num">
                                          {#if p.status === 'voted'}
                                            <span class={voteTone(p.delayMs)}>{formatVoteResponseDuration(p.delayMs)}</span>
                                          {:else if p.status === 'missed'}
                                            <span class="tag err" title="Operator was active when this vote went live; penalized by {formatVoteResponseDuration(p.penaltyMs)}">
                                              MISSED (+{formatVoteResponseDuration(p.penaltyMs)})
                                            </span>
                                          {:else if p.status === 'pre-active-voted'}
                                            <span class="dim" title="Voted after becoming active on a pre-existing proposal; excluded from active-at-launch average">
                                              {formatVoteResponseDuration(p.delayMs)} · PRE-ACTIVE
                                            </span>
                                          {:else}
                                            <span class="dim" title="Node was not yet active when this vote went live">NOT ACTIVE</span>
                                          {/if}
                                        </td>
                                        <td class="dim">
                                          {p.votedAt ? formatLocalDateTime(p.votedAt, { second: undefined }) : `Started ${formatLocalDateTime(p.first_vote_at, { second: undefined })}`}
                                        </td>
                                      </tr>
                                    {/each}
                                  {/if}
                                </tbody>
                              </table>
                            </div>
                            {#if op.voteProposals.length > DEFAULT_PROPOSAL_PREVIEW}
                              <div class="drawer-more">
                                <button type="button" class="bracket-btn" on:click={() => toggleAllVotes(op.operatorAddress)}>
                                  <span class="b-char">[</span><span class="b-key">{showAllProposals ? '−' : '+'}</span><span class="b-char">]</span>
                                  {showAllProposals ? 'show recent 10' : `show all ${op.voteProposals.length} proposals`}
                                </button>
                              </div>
                            {/if}
                          {/if}
                        </div>
                      </td>
                    </tr>
                  {/if}
                {/each}
              {/if}
            </tbody>
          </table>
        </div>

      <!-- TAB 2: BREAKDOWN -->
      {:else if explorerTab === 'breakdown'}
        <div class="bd">
          <p class="bd-intro">
            Across <strong>{model.summary.nodeCount} {scope === 'all' ? 'bonded' : 'active'} nodes</strong>,
            <strong>{model.summary.operatorCount} distinct operator addresses</strong> manage
            <strong>{formatMoneyCompact(model.summary.totalBondRune, model.summary.totalBondUsd, currencyMode)}</strong>
            from <strong>{model.summary.uniqueBpCount.toLocaleString('en-US')} unique bond providers</strong>.
            The largest <strong>{model.summary.opsFor33Slots}</strong> operators control a third of validator slots,
            <strong>{model.summary.opsFor50Slots}</strong> control half, and
            <strong>{model.summary.opsFor667Slots}</strong> control two thirds.
          </p>

          <div class="bd-grid two">
            <!-- 1. Fleet Size -->
            <section class="bd-card" aria-labelledby="bd-fleet">
              <header class="bd-head">
                <h2 id="bd-fleet"><span class="marker">▌</span> FLEET SIZE DISTRIBUTION</h2>
                <span class="bd-scope">{model.summary.operatorCount} OPERATORS</span>
              </header>
              <p class="bd-lede">
                <strong>{model.summary.multiNodeOpCount}</strong> multi-node operators run
                <strong>{model.summary.multiNodeSlotCount}</strong> of {model.summary.nodeCount} nodes
                (<strong>{model.summary.multiNodeSlotPct.toFixed(1)}%</strong> of slots).
              </p>
              <div class="meter-list">
                {#each model.breakdown.fleetCohorts as c (c.id)}
                  <div class="meter-row" title="{c.operatorCount} operators · {c.nodeCount} nodes ({c.nodeSharePct.toFixed(1)}%) · {formatCompact(c.bondRune)} RUNE ({c.bondSharePct.toFixed(1)}%)">
                    <span class="meter-label">{c.label}</span>
                    <span class="bar-track"><span class="bar bar-bond" style="width: {barWidth(c.operatorCount, fleetScale)}"></span></span>
                    <span class="meter-val">{c.operatorCount} <em>({c.nodeCount}n)</em></span>
                  </div>
                {/each}
              </div>
              <div class="stat-row">
                <div class="stat">
                  <span class="stat-value">{model.summary.opsFor33Slots}</span>
                  <span class="stat-label">ops control ≥1/3 of slots</span>
                </div>
                <div class="stat">
                  <span class="stat-value">{model.summary.opsFor50Slots}</span>
                  <span class="stat-label">ops control ≥1/2 of slots</span>
                </div>
                <div class="stat">
                  <span class="stat-value">{model.summary.opsFor667Slots}</span>
                  <span class="stat-label">ops control ≥2/3 of slots</span>
                </div>
              </div>
            </section>

            <!-- 2. Own Bond -->
            <section class="bd-card" aria-labelledby="bd-own">
              <header class="bd-head">
                <h2 id="bd-own"><span class="marker">▌</span> OPERATOR OWN BOND</h2>
                <span class="bd-scope">{model.summary.ownBondPct.toFixed(1)}% DIRECT OWN BOND</span>
              </header>
              <p class="bd-lede">
                Operator addresses hold <strong>{formatMoneyCompact(model.summary.totalOwnBondRune, model.summary.totalOwnBondUsd, currencyMode)}</strong>
                directly on their own nodes (<strong>{model.summary.ownBondPct.toFixed(1)}%</strong> of total bond).
              </p>
              <div class="meter-list">
                {#each model.breakdown.ownBondTiers as t (t.id)}
                  <div class="meter-row" title="{t.operatorCount} operators · {formatCompact(t.bondRune)} RUNE fleet bond ({t.bondSharePct.toFixed(1)}%)">
                    <span class="meter-label">{t.label}</span>
                    <span class="bar-track"><span class="bar bar-amber" style="width: {barWidth(t.operatorCount, ownBondScale)}"></span></span>
                    <span class="meter-val">{t.operatorCount} <em>({t.bondSharePct.toFixed(0)}%)</em></span>
                  </div>
                {/each}
              </div>
              <p class="bd-note">
                Many operators keep a low-balance hot wallet as <code>node_operator_address</code> while bonding from separate cold wallets.
              </p>
            </section>
          </div>

          <div class="bd-grid two">
            <!-- 3. Slash Health -->
            <section class="bd-card" aria-labelledby="bd-slash">
              <header class="bd-head">
                <h2 id="bd-slash"><span class="marker">▌</span> SLASH HEALTH VS MEDIAN</h2>
                <span class="bd-scope">MED {formatWhole(model.summary.medianOpAvgSlash)} PTS / NODE</span>
              </header>
              <p class="bd-lede">
                Operators compared by average live slash points per scoped node relative to the fleet median
                (<strong>{formatWhole(model.summary.medianOpAvgSlash)}</strong> pts/node).
              </p>
              <div class="meter-list">
                {#each model.breakdown.slashTiers as t (t.id)}
                  <div class="meter-row" title="{t.operatorCount} operators · {t.nodeCount} nodes">
                    <span class="meter-label">{t.label}</span>
                    <span class="bar-track">
                      <span
                        class="bar"
                        class:bar-bond={t.id === 'best' || t.id === 'normal'}
                        class:bar-amber={t.id === 'elevated'}
                        class:bar-err={t.id === 'high'}
                        style="width: {barWidth(t.operatorCount, slashScale)}"
                      ></span>
                    </span>
                    <span class="meter-val">{t.operatorCount} <em>({t.nodeCount}n)</em></span>
                  </div>
                {/each}
              </div>
            </section>

            <!-- 4. 2/3 Consensus Governance Responsiveness -->
            <section class="bd-card" aria-labelledby="bd-votes">
              <header class="bd-head">
                <h2 id="bd-votes"><span class="marker">▌</span> 2/3 VOTE RESPONSE SPEED</h2>
                <span class="bd-scope">{model.summary.trackedProposalCount} TRACKED PROPOSALS</span>
              </header>
              <p class="bd-lede">
                Mean operator response delay across <strong>{model.summary.voteBreakdown.upgrade}</strong> upgrades,
                <strong>{model.summary.voteBreakdown.version}</strong> rolling version updates,
                <strong>{model.summary.voteBreakdown.adr}</strong> ADRs, and
                <strong>{model.summary.voteBreakdown.economic}</strong> economic Mimir campaigns (6-month window).
              </p>
              <div class="meter-list">
                {#each model.breakdown.voteSpeedTiers as t (t.id)}
                  <div class="meter-row" title="{t.operatorCount} operators · {t.nodeCount} nodes">
                    <span class="meter-label">{t.label}</span>
                    <span class="bar-track">
                      <span
                        class="bar"
                        class:bar-bond={t.id === 'fast' || t.id === 'day'}
                        class:bar-amber={t.id === 'two-days' || t.id === 'slow'}
                        class:bar-muted={t.id === 'none'}
                        style="width: {barWidth(t.operatorCount, voteSpeedScale)}"
                      ></span>
                    </span>
                    <span class="meter-val">{t.operatorCount} <em>({t.nodeCount}n)</em></span>
                  </div>
                {/each}
              </div>
            </section>
          </div>
        </div>
      {/if}
    </section>

    <!-- Methodology & Caveats Footer Block -->
    <section class="block method-block" aria-label="Methodology and on-chain caveats">
      <div class="sub-panel-head">
        <span><span class="marker">▌</span> METHODOLOGY &amp; ON-CHAIN CAVEATS</span>
        <span class="sub-hint">LIVE DERIVATION FROM /NETWORK-SNAPSHOT + /NODE-VOTES + /NODEOP-LEADERBOARD</span>
      </div>
      <div class="method-grid">
        <p><strong>Own Bond:</strong> Measures RUNE bonded directly by each node's <code>node_operator_address</code> across its own scoped nodes. Operators frequently use a hot operator wallet paired with separate cold bond wallets, which appear as external BPs on-chain.</p>
        <p><strong># of BPs:</strong> Counts unique funded bond provider addresses across an operator's scoped nodes (deduplicated across multi-node fleets). Hover the cell for total funded positions and whitelisted 0-bond slots.</p>
        <p><strong>Slash Points:</strong> Displays average live slash points per scoped node so large fleets compare fairly against solo nodes, with fleet totals and 10-churn <code>nodeop-leaderboard</code> averages available in hover tooltips and the row inspector.</p>
        <p><strong>2/3 Consensus Vote Response:</strong> Tracks 2/3-supermajority governance votes and rolling network version updates over the 6-month window — scheduled <code>UPGRADE-*</code> proposals, rolling <code>set_version</code> releases (excluding hard forks already counted under <code>UPGRADE-*</code>), <code>ADR*</code> votes, and economic Mimirs with ≥10 distinct voting nodes (3-vote operational Mimirs excluded). Separate economic value campaigns (<code>key=value</code>) anchor to each campaign's first vote, and version updates anchor to the first validator <code>set_version</code>. Any item that went live while an operator had an active node counts toward its eligible set; missing an eligible item adds the time until it passed (or reached 2/3 adoption), or uncapped elapsed time since launch if never reached.</p>
      </div>
    </section>
  {/if}

  {#if hoverTip}
    <div
      class="term-tooltip tone-{hoverTip.tone || 'dim'}"
      class:place-above={hoverTip.placeAbove}
      role="tooltip"
      style="left: {hoverTip.x}px; top: {hoverTip.y}px;"
    >
      <div class="tt-head">
        <span class="tt-title">{hoverTip.title}</span>
        {#if hoverTip.pill}
          <span class="tag {hoverTip.pillTone === 'censor' ? 'censor-flag' : (hoverTip.pillTone || 'dim')} tt-pill">{hoverTip.pill}</span>
        {/if}
      </div>
      {#if hoverTip.lines?.length}
        <ul class="tt-lines">
          {#each hoverTip.lines as line}
            <li>{line}</li>
          {/each}
        </ul>
      {/if}
      {#if hoverTip.footer}
        <div class="tt-foot">{hoverTip.footer}</div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .op-page {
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
  .metric-sub { font-family: var(--term-font-mono); font-size: 11.5px; color: var(--term-text-3); font-variant-numeric: tabular-nums; }

  /* Blocks */
  .block {
    background: var(--term-surface);
    border: 1px solid var(--term-border);
    padding: 20px 22px 24px;
    margin-bottom: 24px;
  }
  .marker { color: var(--term-accent); font-family: var(--term-font-mono); }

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
    border: 1px solid #383838;
    background: #141414;
    color: var(--term-text-body);
    font-family: var(--term-font-mono);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    padding: 7px 11px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.07);
    transition: background var(--term-transition), border-color var(--term-transition), color var(--term-transition), box-shadow var(--term-transition);
  }
  .tab-btn:hover {
    border-color: var(--term-accent);
    background: #1c1c1c;
    color: var(--term-text);
    box-shadow: inset 0 1px 0 rgba(24, 224, 120, 0.16);
  }
  .tab-btn:active { transform: translateY(1px); }
  .tab-btn:focus-visible { outline: 1px solid var(--term-accent); outline-offset: 2px; }
  .tab-btn.active {
    border-color: var(--term-accent);
    background: rgba(24, 224, 120, 0.14);
    color: var(--term-accent);
    box-shadow: inset 0 -2px 0 var(--term-accent), inset 0 1px 0 rgba(24, 224, 120, 0.2);
  }
  .tab-count {
    font-size: 10px;
    line-height: 1.3;
    color: var(--term-text-2);
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.14);
    padding: 1px 5px;
  }
  .tab-btn:hover .tab-count {
    color: var(--term-text);
    border-color: rgba(24, 224, 120, 0.35);
  }
  .tab-btn.active .tab-count {
    color: var(--term-accent);
    background: rgba(24, 224, 120, 0.16);
    border-color: rgba(24, 224, 120, 0.45);
  }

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
    font-size: 13px;
    font-variant-numeric: tabular-nums;
  }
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
  .white-col { color: var(--term-text); font-weight: 700; }
  .term-table tbody td { padding: 12px 10px; white-space: nowrap; vertical-align: middle; }
  .op-row { cursor: pointer; transition: background var(--term-transition); }
  .op-row:hover { background: var(--term-surface-hover); }
  .op-row.expanded { background: var(--term-accent-soft); }
  .op-row.has-alert { box-shadow: inset 2px 0 0 var(--term-error); }

  .cell-primary { font-size: 13.5px; line-height: 1.25; font-weight: 600; }
  .cell-sub { font-size: 11px; line-height: 1.25; margin-top: 2px; font-weight: 500; }

  .col-num { width: 32px; text-align: right; }
  .op-main { display: flex; align-items: center; }
  .op-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 4px; padding-left: 14px; }
  .op-tags .tag { margin-left: 0; font-size: 9.5px; padding: 0 5px; line-height: 1.5; }
  .chev { color: var(--term-text-3); margin-right: 5px; font-size: 11px; }
  .addr-link { color: var(--term-text); text-decoration: none; font-weight: 600; }
  .addr-link.op-short { font-weight: 700; letter-spacing: 0.02em; }
  .addr-link:hover { color: var(--term-accent); text-decoration: underline; }

  /* Scale up matrix typography smoothly when the table container has extra room. */
  @container (min-width: 960px) {
    .term-table { font-size: 13.5px; }
    .term-table thead th { font-size: 11.5px; padding: 10px 8px; }
    .term-table tbody td { padding: 10px 8px; }
    .cell-primary, .addr-link.op-short { font-size: 14.5px; }
    .cell-sub { font-size: 11.5px; }
    .op-tags .tag { font-size: 10px; padding: 1px 5px; }
  }
  @container (min-width: 1120px) {
    .term-table { font-size: 14.5px; }
    .term-table thead th { font-size: 12px; padding: 11px 10px; }
    .term-table tbody td { padding: 11px 10px; }
    .cell-primary, .addr-link.op-short { font-size: 15.5px; }
    .cell-sub { font-size: 12px; }
    .op-tags .tag { font-size: 10.5px; padding: 1px 6px; }
    .sub-table { font-size: 13px; }
    .sub-table th { font-size: 11px; padding: 8px 10px; }
    .sub-table td { padding: 7px 10px; }
  }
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
  .op-rb-name {
    margin-left: 6px;
    color: #2dd4bf;
    font-family: var(--term-font-mono);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.01em;
    max-width: 170px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .node-rb-name {
    margin-left: 6px;
    color: #2dd4bf;
    font-size: 11.5px;
    font-weight: 600;
  }

  .tag {
    display: inline-block;
    font-family: var(--term-font-mono);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.06em;
    padding: 1px 5px;
    border: 1px solid var(--term-border);
    color: var(--term-text-3);
    margin-left: 4px;
  }
  .tag:first-child { margin-left: 0; }
  .tag.ok { color: var(--term-accent); border-color: var(--term-accent-edge); background: var(--term-accent-soft); }
  .tag.warn,
  .tag.amber { color: var(--term-amber); border-color: var(--term-amber-edge); background: var(--term-amber-soft); }
  .tag.err { color: var(--term-error); border-color: rgba(255, 107, 120, 0.5); background: rgba(255, 107, 120, 0.1); }
  .tag.censor-flag {
    color: #ffe4e6;
    border-color: #ff3b4e;
    background: rgba(220, 38, 38, 0.32);
    box-shadow: 0 0 8px rgba(255, 59, 78, 0.38);
    font-weight: 800;
    letter-spacing: 0.08em;
    cursor: help;
  }
  .tag.censor-flag:hover {
    background: rgba(220, 38, 38, 0.48);
    box-shadow: 0 0 11px rgba(255, 59, 78, 0.55);
  }
  .tag.info { color: var(--term-info); border-color: rgba(120, 176, 255, 0.45); background: rgba(120, 176, 255, 0.1); }
  .tag.rb { color: #2dd4bf; border-color: rgba(45, 212, 191, 0.45); background: rgba(45, 212, 191, 0.1); }
  .tag.tag-link { text-decoration: none; }
  .tag.tag-link:hover { border-color: #2dd4bf; background: rgba(45, 212, 191, 0.2); }
  .tag.dim { color: var(--term-text-4); }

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
  .drawer-title { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-family: var(--term-font-mono); font-size: 12px; color: var(--term-text); }
  .drawer-links { display: flex; flex-wrap: wrap; gap: 6px; }
  .drawer-kpis {
    display: grid;
    grid-template-columns: 1.7fr repeat(3, minmax(0, 1fr));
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

  .drawer-subtabs {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--term-border);
  }
  .subtype-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-left: auto;
    font-family: var(--term-font-mono);
    font-size: 11px;
    color: var(--term-text-3);
  }
  .mini-stat strong { color: var(--term-text); }

  .sub-table-wrap { overflow-x: auto; border: 1px solid var(--term-border-faint); background: var(--term-surface); }
  .sub-table { width: 100%; border-collapse: collapse; font-family: var(--term-font-mono); font-size: 12.5px; font-variant-numeric: tabular-nums; }
  .sub-table th {
    text-align: left;
    padding: 8px 9px;
    font-size: 10.5px;
    color: var(--term-text-3);
    border-bottom: 1px solid var(--term-border);
    background: var(--term-surface-deep);
    white-space: nowrap;
  }
  .sub-table td { padding: 7px 9px; border-bottom: 1px solid var(--term-border-faint); white-space: nowrap; }
  .sub-table th.num,
  .sub-table td.num { text-align: right; }
  .sub-table td.op-nodes-cell { white-space: normal; }
  .op-node-chips { margin-left: 8px; }
  .op-node-sep { margin-right: 4px; }
  .addr-link.dim-link { color: var(--term-text-2); font-weight: 500; }
  .addr-link.dim-link:hover { color: var(--term-accent); }
  .drawer-more { display: flex; justify-content: center; }

  /* Breakdown tab */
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

  .bd { display: flex; flex-direction: column; gap: 16px; }
  .bd-intro { margin: 0; max-width: 94ch; font-size: 14px; line-height: 1.6; color: var(--term-text-2); }
  .bd-intro strong, .bd-lede strong { color: var(--term-text); font-weight: 700; }
  .bd-grid { display: grid; gap: 16px; }
  .bd-grid.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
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
  .bd-scope { font-family: var(--term-font-mono); font-size: 11px; font-weight: 600; letter-spacing: 0.08em; color: var(--term-text-3); }
  .bd-lede { margin: 0; font-size: 14px; line-height: 1.55; color: var(--term-text-2); }
  .bd-note { margin: 0; font-size: 13px; line-height: 1.5; color: var(--term-text-3); }
  .bd-note code {
    font-family: var(--term-font-mono);
    font-size: 11.5px;
    color: var(--term-accent);
    background: var(--term-border-faint);
    border: 1px solid var(--term-border);
    padding: 0 4px;
  }

  .meter-list { display: flex; flex-direction: column; gap: 9px; }
  .meter-row {
    display: grid;
    grid-template-columns: 150px minmax(0, 1fr) 92px;
    align-items: center;
    gap: 12px;
    font-family: var(--term-font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .meter-label { color: var(--term-text-2); font-weight: 600; }
  .bar-track { display: block; height: 10px; background: var(--term-border-faint); min-width: 0; }
  .bar { display: block; height: 100%; }
  .bar-bond { background: var(--term-accent); }
  .bar-amber { background: var(--term-amber); }
  .bar-err { background: var(--term-error); }
  .bar-muted { background: var(--term-text-5); }
  .meter-val { color: var(--term-text); text-align: right; white-space: nowrap; }
  .meter-val em { font-style: normal; color: var(--term-text-3); margin-left: 3px; }

  .stat-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px 18px; border-top: 1px solid var(--term-border-faint); padding-top: 10px; }
  .stat { display: flex; flex-direction: column; gap: 3px; }
  .stat-value { font-family: var(--term-font-mono); font-size: 22px; font-weight: 800; line-height: 1.1; color: var(--term-text); }
  .stat-label { font-size: 12.5px; line-height: 1.4; color: var(--term-text-3); }

  /* Methodology footer */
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
  .amber, .warn { color: var(--term-amber); }
  .err { color: var(--term-error); }
  .info { color: var(--term-info); }
  .dim { color: var(--term-text-3); }
  .sep { color: var(--term-text-5); margin: 0 3px; }

  .term-tooltip {
    position: fixed;
    z-index: 700;
    width: 330px;
    max-width: calc(100vw - 24px);
    padding: 10px 12px;
    background: #0d0d0d;
    border: 1px solid var(--term-border);
    font-family: var(--term-font-mono);
    font-size: 11px;
    line-height: 1.45;
    color: var(--term-text-2);
    pointer-events: none;
  }
  .term-tooltip.place-above { transform: translateY(-100%); }
  .term-tooltip.tone-err { border-color: rgba(255, 59, 78, 0.72); box-shadow: 0 0 14px rgba(255, 59, 78, 0.22); }
  .tt-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-bottom: 6px;
    margin-bottom: 6px;
    border-bottom: 1px solid var(--term-border-faint);
  }
  .tt-title { font-size: 11px; font-weight: 700; letter-spacing: 0.06em; color: var(--term-text); }
  .tt-pill { margin-left: 0; }
  .tt-lines { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .tt-lines li { color: var(--term-text-2); word-break: break-word; }
  .tt-foot {
    margin-top: 7px;
    padding-top: 5px;
    border-top: 1px dashed var(--term-border-faint);
    font-size: 10px;
    color: var(--term-text-4);
    overflow-wrap: anywhere;
  }

  @media (max-width: 1180px) {
    .metric-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .metric-cell:nth-child(2) { border-right: none; }
    .metric-cell:nth-child(-n+2) { border-bottom: 1px solid var(--term-border); }
    .bd-grid.two,
    .method-grid { grid-template-columns: 1fr; }
    .drawer-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 640px) {
    .op-page { padding: 16px 12px 40px; }
    .page-title { font-size: 24px; }
    .block { padding: 16px 14px 18px; }
    .metric-cell { min-height: 0; }
    .stat-row { grid-template-columns: 1fr; }
    .meter-row { grid-template-columns: 120px minmax(0, 1fr) 76px; gap: 8px; }
    .metric-grid { grid-template-columns: 1fr; }
    .metric-cell { border-right: none; border-bottom: 1px solid var(--term-border); }
    .metric-cell:last-child { border-bottom: none; }
    .drawer-kpis { grid-template-columns: 1fr; }
    .subtype-pills { margin-left: 0; }
  }
</style>
