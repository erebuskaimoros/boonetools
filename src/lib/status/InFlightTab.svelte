<script>
  import { getAssetLogo, getChainLogo } from '../constants/assets.js';
  import { formatLocalDateTime } from '../utils/datetime.js';
  import { buildInFlightModel } from './in-flight.js';

  /** @type {Record<string, any> | null} */
  export let rawData = null;
  export let loading = false;
  export let refreshing = false;
  export let error = '';
  /** @type {string[]} */
  export let warnings = [];
  export let fetchedAtMs = 0;
  export let currentHeight = 0;
  export let secondsPerBlock = 6;
  export let countdownNowMs = Date.now();
  export let heightAnchorMs = Date.now();

  const number = new Intl.NumberFormat('en-US');
  const usdExact = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });

  const SWAPS_PAGE_SIZE = 10;
  const OUTBOUND_ITEMS_PREVIEW = 10;
  const BLAME_PAGE_SIZE = 12;

  let activeSwapTab = 'streaming'; // 'streaming' | 'limit'
  let streamingPage = 1;
  let limitFilter = 'all'; // 'all' | 'streaming'
  let selectedLimitPairKey = '';
  let limitPage = 1;
  let blameScope = 'since_churn'; // 'since_churn' | 'all_time'
  let showAllBlame = false;
  /** @type {Record<string, boolean>} */
  let outboundAssetOpen = {};
  /** @type {Record<string, boolean>} */
  let outboundAssetShowAll = {};

  $: model = rawData
    ? buildInFlightModel({
        ...rawData,
        currentHeight,
        secondsPerBlock
      })
    : null;

  $: elapsedSinceAnchorSec = Math.max(0, (countdownNowMs - heightAnchorMs) / 1_000);

  // Market Streaming Swaps pagination (10 per page)
  $: streamingRows = model ? model.marketStreaming.rows : [];
  $: streamingTotalPages = Math.max(1, Math.ceil(streamingRows.length / SWAPS_PAGE_SIZE));
  $: if (streamingPage > streamingTotalPages) streamingPage = streamingTotalPages;
  $: streamingStartIdx = (streamingPage - 1) * SWAPS_PAGE_SIZE;
  $: visibleStreamingRows = streamingRows.slice(streamingStartIdx, streamingStartIdx + SWAPS_PAGE_SIZE);

  // Standing Limit Swaps filtering + pagination (10 per page)
  $: filteredLimitRows = model
    ? model.limitSwaps.rows.filter((row) => {
        if (limitFilter === 'streaming' && !row.isStreaming) return false;
        if (selectedLimitPairKey) {
          const rowKey = pairKey(row.source.raw, row.target.raw);
          if (rowKey !== selectedLimitPairKey) return false;
        }
        return true;
      })
    : [];
  $: limitTotalPages = Math.max(1, Math.ceil(filteredLimitRows.length / SWAPS_PAGE_SIZE));
  $: if (limitPage > limitTotalPages) limitPage = limitTotalPages;
  $: limitStartIdx = (limitPage - 1) * SWAPS_PAGE_SIZE;
  $: visibleLimitRows = filteredLimitRows.slice(limitStartIdx, limitStartIdx + SWAPS_PAGE_SIZE);

  $: totalOutboundCount = model
    ? model.outboundQueue.count + model.scheduledOutbounds.count
    : 0;

  $: activeBlameRows = model
    ? (blameScope === 'all_time' ? model.tssBlame.allTimeRows : model.tssBlame.sinceChurnRows)
    : [];

  $: visibleBlameRows = showAllBlame ? activeBlameRows : activeBlameRows.slice(0, BLAME_PAGE_SIZE);

  function pairKey(src, tgt) {
    return `${String(src || '').toUpperCase()}->${String(tgt || '').toUpperCase()}`;
  }

  function toggleLimitPairFilter(pair) {
    const key = pairKey(pair.source.raw, pair.target.raw);
    selectedLimitPairKey = selectedLimitPairKey === key ? '' : key;
    limitPage = 1;
  }

  function setLimitFilter(next) {
    limitFilter = next;
    limitPage = 1;
  }

  function isOutboundAssetOpen(key, groupCount) {
    if (Object.prototype.hasOwnProperty.call(outboundAssetOpen, key)) {
      return outboundAssetOpen[key];
    }
    return groupCount === 1 && totalOutboundCount <= 8;
  }

  function handleOutboundAssetToggle(key, event) {
    const details = /** @type {HTMLDetailsElement} */ (event.currentTarget);
    if (outboundAssetOpen[key] !== details.open) {
      outboundAssetOpen = { ...outboundAssetOpen, [key]: details.open };
    }
  }

  function toggleOutboundAssetShowAll(key) {
    outboundAssetShowAll = { ...outboundAssetShowAll, [key]: !outboundAssetShowAll[key] };
  }

  function txUrl(txId) {
    return `https://thorchain.net/tx/${encodeURIComponent(txId)}`;
  }

  function shortHash(value, start = 6, end = 6) {
    const text = String(value || '').trim();
    if (!text) return '-';
    if (text.length <= start + end + 1) return text;
    return `${text.slice(0, start)}…${text.slice(-end)}`;
  }

  function formatUsd(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return '-';
    const n = Number(value);
    if (n === 0) return '$0.00';
    if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 10_000) return `$${(n / 1_000).toFixed(1)}K`;
    if (n >= 0.01) return usdExact.format(n);
    return '<$0.01';
  }

  function formatAmount(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n === 0) return '0';
    if (n >= 100_000) return number.format(Math.round(n));
    if (n >= 1_000) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
    if (n >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
    return n.toLocaleString('en-US', { maximumFractionDigits: 5 });
  }

  function formatCompactDuration(seconds) {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s < 0) return '-';
    const total = Math.floor(s);
    const days = Math.floor(total / 86_400);
    const hours = Math.floor((total % 86_400) / 3_600);
    const minutes = Math.floor((total % 3_600) / 60);
    const secs = total % 60;
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    if (minutes > 0) return `${minutes}m ${secs}s`;
    return `${secs}s`;
  }

  function liveCountdown(baseSeconds) {
    if (baseSeconds === null || baseSeconds === undefined || !Number.isFinite(Number(baseSeconds))) {
      return '-';
    }
    const remaining = Math.max(0, Math.floor(Number(baseSeconds) - elapsedSinceAnchorSec));
    return formatCompactDuration(remaining);
  }

  function resolveCoinLogo(assetObj) {
    return (
      getAssetLogo(assetObj?.raw) ||
      getAssetLogo(assetObj?.poolKey) ||
      getChainLogo(assetObj?.chain) ||
      '/assets/coins/fallback-logo.svg'
    );
  }

  function assetKindTag(kind) {
    if (kind === 'TRADE') return 'TRADE';
    if (kind === 'SECURED') return 'SEC';
    if (kind === 'SYNTH') return 'SYNTH';
    return '';
  }

  function memoTone(memoType) {
    if (memoType === 'REFUND') return 'warn';
    if (memoType === 'MIGRATE' || memoType === 'CONSOLIDATE') return 'info';
    if (memoType === 'RAGNAROK') return 'err';
    return 'ok';
  }

  function formatFailPct(pct) {
    const n = Number(pct);
    if (!Number.isFinite(n) || n <= 0) return '0%';
    if (n < 1) return '<1%';
    return `${Math.round(n)}%`;
  }

  function outboundStatusLabel(row) {
    if (row.status === 'signing_paused') return 'SIGNING PAUSED';
    if (row.status === 'scheduled_retry') return `RETRY #${number.format(row.targetHeight)}`;
    if (row.status === 'delayed') return `DELAYED ${number.format(row.blocksDelta)}b`;
    return 'SIGNING';
  }
</script>

<div class="in-flight-root">
  {#if error && !model}
    <div class="if-alert err"><span>ERR</span>{error}</div>
  {:else if loading && !model}
    <div class="if-loading"><span>▓░░░░</span> Reading live THORNode queues, streaming swaps, limit orders, and outbounds...</div>
  {:else if model}
    {#if error}
      <div class="if-alert warn"><span>WRN</span>{error}</div>
    {:else if warnings.length > 0}
      <div class="if-alert warn">
        <span>WRN</span>Partial THORNode snapshot ({warnings.length} endpoint{warnings.length === 1 ? '' : 's'} unavailable): {warnings.slice(0, 2).join('; ')}
      </div>
    {/if}

    <!-- Compact In-flight KPI Summary Strip -->
    <section class="if-kpi-grid" aria-label="In-flight summary">
      <div class="if-kpi">
        <span class="if-kpi-index">01</span>
        <span class="if-kpi-label">Market Streaming</span>
        <strong>{number.format(model.marketStreaming.count)}</strong>
        <small>
          {#if model.marketStreaming.pausedCount > 0}
            <em class="tone-ok">{formatUsd(model.marketStreaming.activeDepositUsd)} active</em>
            · <em class="tone-warn">{formatUsd(model.marketStreaming.pausedDepositUsd)} halted</em>
          {:else if model.marketStreaming.failingCount > 0}
            {formatUsd(model.marketStreaming.totalDepositUsd)} · <em class="tone-warn">{model.marketStreaming.failingCount} w/ failed sub</em>
          {:else}
            {formatUsd(model.marketStreaming.totalDepositUsd)} · active
          {/if}
        </small>
      </div>
      <div class="if-kpi">
        <span class="if-kpi-index">02</span>
        <span class="if-kpi-label">Open Limit Swaps</span>
        <strong>{number.format(model.limitSwaps.totalCount)}</strong>
        <small>
          {#if model.limitSwaps.haltedCount > 0}
            <em class="tone-ok">{formatUsd(model.limitSwaps.activeValueUsd)} active</em>
            · <em class="tone-warn">{formatUsd(model.limitSwaps.haltedValueUsd)} halted</em>
          {:else if model.limitSwaps.streamingCount > 0}
            {formatUsd(model.limitSwaps.totalValueUsd)} · <em class="tone-ok">{model.limitSwaps.streamingCount} streaming</em>
          {:else}
            {formatUsd(model.limitSwaps.totalValueUsd)} · resting
          {/if}
        </small>
      </div>
      <div class="if-kpi">
        <span class="if-kpi-index">03</span>
        <span class="if-kpi-label">Outbound / Scheduled</span>
        <strong>{number.format(model.outboundQueue.count)} <span class="kpi-slash">/</span> {number.format(model.scheduledOutbounds.count)}</strong>
        <small>
          {formatUsd(model.outboundQueue.totalUsd + model.scheduledOutbounds.totalValueUsd)}
          {#if model.outboundQueue.signingPausedCount > 0}
            · <em class="tone-warn">{model.outboundQueue.signingPausedCount} signing paused</em>
          {:else}
            · keysign pipeline
          {/if}
        </small>
      </div>
      <div class="if-kpi">
        <span class="if-kpi-index">04</span>
        <span class="if-kpi-label">TSS Blame (Churn)</span>
        <strong>{number.format(model.tssBlame.nodesWithAnySinceChurn)} <span class="kpi-unit">nodes</span></strong>
        <small>
          {number.format(model.tssBlame.totalKeysignSinceChurn)} keysign · {number.format(model.tssBlame.totalKeygenSinceChurn)} keygen
        </small>
      </div>
    </section>

    <!-- =================================================================
         PRIMARY 2-COLUMN LIVE FLOW: SWAPS (TABBED) | OUTBOUNDS
         ================================================================= -->
    <div class="if-main-grid">
      <!-- LEFT PANEL: TABBED SWAPS (STREAMING SWAPS | LIMIT SWAPS) -->
      <section class="if-block if-panel" aria-label="In-flight swaps">
        <div class="if-panel-tabs" role="tablist" aria-label="In-flight swap queues">
          <button
            type="button"
            role="tab"
            id="if-swap-tab-streaming"
            aria-selected={activeSwapTab === 'streaming'}
            aria-controls="if-swap-panel-streaming"
            class="if-panel-tab"
            class:active={activeSwapTab === 'streaming'}
            on:click={() => (activeSwapTab = 'streaming')}
          >
            Streaming Swaps <span class="tab-count">{number.format(model.marketStreaming.count)}</span>
          </button>
          <button
            type="button"
            role="tab"
            id="if-swap-tab-limit"
            aria-selected={activeSwapTab === 'limit'}
            aria-controls="if-swap-panel-limit"
            class="if-panel-tab"
            class:active={activeSwapTab === 'limit'}
            on:click={() => (activeSwapTab = 'limit')}
          >
            Limit Swaps <span class="tab-count">{number.format(model.limitSwaps.totalCount)}</span>
          </button>
          <span class="if-live-dot" title="Live THORNode swap queue"></span>
        </div>

        {#if activeSwapTab === 'streaming'}
          <div role="tabpanel" id="if-swap-panel-streaming" aria-labelledby="if-swap-tab-streaming" class="if-panel-body">
            <div class="if-totals-bar">
              {#if model.marketStreaming.pausedCount > 0}
                <div class="if-total-item" title={`Total streaming volume: ${formatUsd(model.marketStreaming.totalDepositUsd)} across ${number.format(model.marketStreaming.count)} swaps`}>
                  <span>Active</span>
                  <strong class="tone-ok">{formatUsd(model.marketStreaming.activeDepositUsd)}</strong>
                  <em class="if-bar-cnt">({number.format(model.marketStreaming.activeCount)})</em>
                </div>
                <span class="if-bar-sep">|</span>
                <div class="if-total-item">
                  <span>Halted</span>
                  <strong class="tone-warn">{formatUsd(model.marketStreaming.pausedDepositUsd)}</strong>
                  <em class="if-bar-cnt">({number.format(model.marketStreaming.pausedCount)})</em>
                </div>
                {#if model.marketStreaming.rapidCount > 0}
                  <em class="if-rapid-count bar-right" title={`interval=0 rapid swaps (up to ${model.marketStreaming.rapidSwapMax} sub-swaps/blk)`}>
                    {model.marketStreaming.rapidCount} rapid
                  </em>
                {/if}
              {:else}
                <div class="if-total-item">
                  <span>Active</span>
                  <strong class="tone-ok">{formatUsd(model.marketStreaming.totalDepositUsd)}</strong>
                </div>
                <span class="if-bar-sep">|</span>
                <div class="if-total-item">
                  <span>Count</span>
                  <strong>{number.format(model.marketStreaming.count)}</strong>
                  {#if model.marketStreaming.rapidCount > 0}
                    <em class="if-rapid-count" title={`interval=0 rapid swaps (up to ${model.marketStreaming.rapidSwapMax} sub-swaps/blk)`}>
                      ({model.marketStreaming.rapidCount} rapid)
                    </em>
                  {/if}
                </div>
              {/if}
            </div>

            {#if streamingRows.length === 0}
              <div class="if-empty clean"><span>✓</span>No active market streaming swaps.</div>
            {:else}
              <div class="if-swap-list">
                {#each visibleStreamingRows as row (row.txId)}
                  <div class="if-swap-item" class:item-warn={row.isPaused || row.failedCount > 0}>
                    <div class="if-swap-top">
                      <div class="if-swap-route" title={`${row.source.raw} → ${row.target.raw}`}>
                        <span class="if-amt">{formatAmount(row.depositAmount)}</span>
                        <span class="if-asset-token">
                          <img class="if-coin-icon" src={resolveCoinLogo(row.source)} alt="" aria-hidden="true" />
                          <strong>{row.source.label}</strong>
                        </span>
                        {#if assetKindTag(row.source.kind)}
                          <span class="if-kind-tag">{assetKindTag(row.source.kind)}</span>
                        {/if}
                        <span class="if-arrow">→</span>
                        {#if row.outAmount > 0}
                          <span class="if-amt">{formatAmount(row.outAmount)}</span>
                        {/if}
                        <span class="if-asset-token">
                          <img class="if-coin-icon" src={resolveCoinLogo(row.target)} alt="" aria-hidden="true" />
                          <strong>{row.target.label}</strong>
                        </span>
                        {#if assetKindTag(row.target.kind) && assetKindTag(row.target.kind) !== assetKindTag(row.source.kind)}
                          <span class="if-kind-tag">{assetKindTag(row.target.kind)}</span>
                        {/if}
                      </div>
                      <div class="if-swap-right">
                        <strong class="if-usd">{formatUsd(row.depositUsd)}</strong>
                        <a class="if-tx" href={txUrl(row.txId)} target="_blank" rel="noopener noreferrer" title={row.txId}>
                          {shortHash(row.txId, 6, 4)} <span>↗</span>
                        </a>
                      </div>
                    </div>

                    <div class="if-prog-row">
                      <div class="if-prog-bar"><i style={`width: ${row.progressPct}%`} class:warn={row.isPaused}></i></div>
                      <span class="if-prog-pct">{row.progressPct}%</span>
                      <span class="if-prog-cnt">({number.format(row.count)}/{number.format(row.quantity)})</span>
                    </div>

                    <div class="if-swap-meta">
                      <div class="if-swap-meta-left">
                        {#if row.isRapid}
                          <span
                            class="if-badge info mini"
                            title={row.rapidMaxPerBlock > 1
                              ? `Rapid swap (interval=0): executes up to ${row.rapidMaxPerBlock} sub-swaps/block when counter-directional liquidity clears, or 1/block otherwise.`
                              : 'Rapid swap (interval=0): executes up to 1 sub-swap/block.'}
                          >
                            RAPID{row.rapidMaxPerBlock > 1 ? ` ≤${row.rapidMaxPerBlock}/BLK` : ''}
                          </span>
                        {:else}
                          <span>{row.interval} blk/swap</span>
                        {/if}
                        {#if row.tradingHalted}
                          <span class="if-badge warn mini">TRADING HALTED</span>
                        {:else if row.isPaused}
                          <span
                            class="if-badge warn mini"
                            title={`Last sub-swap at #${number.format(row.lastHeight)} (${number.format(row.stalledBlocks)} blocks ago)`}
                          >
                            PAUSED · {formatCompactDuration(row.stalledBlocks * model.secondsPerBlock)}
                          </span>
                        {:else if row.isRapid && row.rapidMaxPerBlock > 1 && row.etaMinSeconds !== null && row.etaMaxSeconds !== null && row.etaMinSeconds < row.etaMaxSeconds}
                          <span class="if-eta-inline" aria-live="off">
                            ETA ~{liveCountdown(row.etaMinSeconds)}–{liveCountdown(row.etaMaxSeconds)} · {number.format(row.remainingSubSwaps)} left
                          </span>
                        {:else}
                          <span class="if-eta-inline" aria-live="off">
                            ETA ~{liveCountdown(row.etaSeconds)} · {number.format(row.remainingSubSwaps)} left
                          </span>
                        {/if}
                      </div>
                      {#if row.failedCount > 0}
                        <span
                          class="if-fail-pill"
                          title={`${row.failedCount}/${Math.max(row.count, row.failedCount)} attempts failed${row.failedSwapReasons.length > 0 ? ` · ${row.failedSwapReasons.join(' | ')}` : ''}`}
                        >
                          {formatFailPct(row.failedPct)} FAILED
                        </span>
                      {/if}
                    </div>
                  </div>
                {/each}
              </div>

              <div class="if-table-foot">
                <span class="if-foot-count">
                  {streamingStartIdx + 1}–{Math.min(streamingStartIdx + SWAPS_PAGE_SIZE, streamingRows.length)} of {number.format(streamingRows.length)}
                </span>
                <div class="if-pager" aria-label="Streaming swaps pagination">
                  <button
                    type="button"
                    class="if-more-btn"
                    disabled={streamingPage <= 1}
                    on:click={() => (streamingPage = Math.max(1, streamingPage - 1))}
                  >[&lt; prev]</button>
                  <span class="if-page-num">{streamingPage} / {streamingTotalPages}</span>
                  <button
                    type="button"
                    class="if-more-btn"
                    disabled={streamingPage >= streamingTotalPages}
                    on:click={() => (streamingPage = Math.min(streamingTotalPages, streamingPage + 1))}
                  >[next &gt;]</button>
                </div>
              </div>
            {/if}
          </div>
        {:else}
          <div role="tabpanel" id="if-swap-panel-limit" aria-labelledby="if-swap-tab-limit" class="if-panel-body">
            <div class="if-totals-bar">
              {#if model.limitSwaps.haltedCount > 0}
                <div class="if-total-item" title={`Total limit order volume: ${formatUsd(model.limitSwaps.totalValueUsd)} across ${number.format(model.limitSwaps.totalCount)} orders`}>
                  <span>Active</span>
                  <strong class="tone-ok">{formatUsd(model.limitSwaps.activeValueUsd)}</strong>
                  <em class="if-bar-cnt">({number.format(model.limitSwaps.activeCount)})</em>
                </div>
                <span class="if-bar-sep">|</span>
                <div class="if-total-item">
                  <span>Halted</span>
                  <strong class="tone-warn">{formatUsd(model.limitSwaps.haltedValueUsd)}</strong>
                  <em class="if-bar-cnt">({number.format(model.limitSwaps.haltedCount)})</em>
                </div>
              {:else}
                <div class="if-total-item">
                  <span>Active</span>
                  <strong class="tone-ok">{formatUsd(model.limitSwaps.totalValueUsd)}</strong>
                </div>
                <span class="if-bar-sep">|</span>
                <div class="if-total-item">
                  <span>Count</span>
                  <strong>{number.format(model.limitSwaps.totalCount)}</strong>
                </div>
              {/if}
              <div class="if-seg bar-seg" role="group" aria-label="Filter limit swaps">
                <button
                  type="button"
                  class:active={limitFilter === 'all'}
                  on:click={() => setLimitFilter('all')}
                >ALL</button>
                <button
                  type="button"
                  class:active={limitFilter === 'streaming'}
                  on:click={() => setLimitFilter('streaming')}
                >STREAM ({number.format(model.limitSwaps.streamingCount)})</button>
              </div>
            </div>

            {#if model.limitSwaps.topPairs.length > 0}
              <div class="if-chip-strip" aria-label="Top resting limit swap pairs">
                <span class="if-chip-label">TOP</span>
                {#each model.limitSwaps.topPairs.slice(0, 5) as pair}
                  {@const key = pairKey(pair.source.raw, pair.target.raw)}
                  <button
                    type="button"
                    class="if-pair-chip"
                    class:selected={selectedLimitPairKey === key}
                    title={`${pair.source.raw} → ${pair.target.raw} (${pair.count} orders, ${formatUsd(pair.valueUsd)})`}
                    on:click={() => toggleLimitPairFilter(pair)}
                  >
                    <span>{pair.source.label}→{pair.target.label}</span>
                    <em>{pair.count}</em>
                    <strong>{formatUsd(pair.valueUsd)}</strong>
                  </button>
                {/each}
                {#if selectedLimitPairKey}
                  <button type="button" class="if-clear-chip" on:click={() => { selectedLimitPairKey = ''; limitPage = 1; }}>[×]</button>
                {/if}
              </div>
            {/if}

            {#if filteredLimitRows.length === 0}
              <div class="if-empty clean">
                <span>✓</span>
                {#if selectedLimitPairKey || limitFilter !== 'all'}
                  No open limit swaps match the current filter.
                {:else}
                  No open standing limit swaps.
                {/if}
              </div>
            {:else}
              <div class="if-swap-list">
                {#each visibleLimitRows as row (row.txId)}
                  <div class="if-swap-item" class:item-streaming={row.isStreaming}>
                    <div class="if-swap-top">
                      <div class="if-swap-route" title={`${row.source.raw} → ${row.target.raw}`}>
                        <span class="if-amt">{formatAmount(row.depositAmount)}</span>
                        <span class="if-asset-token">
                          <img class="if-coin-icon" src={resolveCoinLogo(row.source)} alt="" aria-hidden="true" />
                          <strong>{row.source.label}</strong>
                        </span>
                        {#if assetKindTag(row.source.kind)}
                          <span class="if-kind-tag">{assetKindTag(row.source.kind)}</span>
                        {/if}
                        <span class="if-arrow">→</span>
                        <span class="if-amt">{formatAmount(row.tradeTargetAmount)}</span>
                        <span class="if-asset-token">
                          <img class="if-coin-icon" src={resolveCoinLogo(row.target)} alt="" aria-hidden="true" />
                          <strong>{row.target.label}</strong>
                        </span>
                      </div>
                      <div class="if-swap-right">
                        <strong class="if-usd">{formatUsd(row.depositUsd)}</strong>
                        <a class="if-tx" href={txUrl(row.txId)} target="_blank" rel="noopener noreferrer" title={row.txId}>
                          {shortHash(row.txId, 6, 4)} <span>↗</span>
                        </a>
                      </div>
                    </div>

                    <div class="if-prog-row">
                      <div class="if-prog-bar"><i style={`width: ${row.filledPct}%`}></i></div>
                      <span class="if-prog-pct">{row.filledPct > 0 ? `${row.filledPct.toFixed(1)}%` : '0%'}</span>
                      <span class="if-prog-cnt">filled</span>
                    </div>

                    <div class="if-swap-meta">
                      <div class="if-swap-meta-left">
                        {#if row.isStreaming}
                          <span class="if-badge ok mini">STREAMING</span>
                        {/if}
                        {#if row.tradingHalted}
                          <span class="if-badge warn mini">HALTED</span>
                        {/if}
                        <span title={`${number.format(row.ageBlocks)} blocks old`}>age {formatCompactDuration(row.ageSeconds)}</span>
                        {#if row.expiryBlocks > 0}
                          <span
                            class:tone-warn={row.expiryBlocks < 1_440}
                            title={`Expires in ${number.format(row.expiryBlocks)} blocks`}
                          >
                            · exp {formatCompactDuration(row.expirySeconds)}
                          </span>
                        {/if}
                      </div>
                      {#if row.failedCount > 0}
                        <span
                          class="if-fail-pill"
                          title={`${row.failedCount}/${Math.max(row.streamingCount, row.failedCount)} attempts failed${row.failedSwapReasons.length > 0 ? ` · ${row.failedSwapReasons.join(' | ')}` : ''}`}
                        >
                          {formatFailPct(row.failedPct)} FAILED
                        </span>
                      {/if}
                    </div>
                  </div>
                {/each}
              </div>

              <div class="if-table-foot">
                <span class="if-foot-count">
                  {limitStartIdx + 1}–{Math.min(limitStartIdx + SWAPS_PAGE_SIZE, filteredLimitRows.length)} of {number.format(filteredLimitRows.length)}
                </span>
                <div class="if-pager" aria-label="Limit swaps pagination">
                  <button
                    type="button"
                    class="if-more-btn"
                    disabled={limitPage <= 1}
                    on:click={() => (limitPage = Math.max(1, limitPage - 1))}
                  >[&lt; prev]</button>
                  <span class="if-page-num">{limitPage} / {limitTotalPages}</span>
                  <button
                    type="button"
                    class="if-more-btn"
                    disabled={limitPage >= limitTotalPages}
                    on:click={() => (limitPage = Math.min(limitTotalPages, limitPage + 1))}
                  >[next &gt;]</button>
                </div>
              </div>
            {/if}
          </div>
        {/if}
      </section>

      <!-- RIGHT PANEL: ONGOING OUTBOUNDS (SCHEDULED + IMMEDIATE BY ASSET) -->
      <section
        class="if-block if-panel"
        class:block-warn={model.outboundQueue.signingPausedCount > 0}
        aria-labelledby="if-outbounds-heading"
      >
        <div class="if-panel-tabs">
          <h2 id="if-outbounds-heading" class="if-panel-tab active static-tab">
            Ongoing Outbounds <span class="tab-count">{number.format(totalOutboundCount)}</span>
          </h2>
          <span class="if-live-dot" class:warn={model.outboundQueue.signingPausedCount > 0} title="Live THORNode outbound pipeline"></span>
        </div>

        <div class="if-panel-body">
          <!-- Stacked Scheduled -> Immediate Summary Bars -->
          <div class="if-ob-flow">
            <div class="if-ob-stage scheduled">
              <span class="if-badge info">SCHEDULED</span>
              <div class="if-ob-stage-metrics">
                <span>Amount <strong>{formatUsd(model.scheduledOutbounds.totalValueUsd)}</strong></span>
                <span class="if-bar-sep">|</span>
                <span>Count <strong>{number.format(model.scheduledOutbounds.count)}</strong></span>
                {#if model.scheduledOutbounds.scheduledCloutRune > 0}
                  <span class="if-bar-sep">|</span>
                  <span class="if-dim">clout {formatAmount(model.scheduledOutbounds.scheduledCloutRune)} ᚱ</span>
                {/if}
              </div>
            </div>

            <div class="if-ob-arrow" aria-hidden="true"><span>↓</span></div>

            <div class="if-ob-stage immediate" class:has-paused={model.outboundQueue.signingPausedCount > 0}>
              <span class="if-badge" class:ok={model.outboundQueue.signingPausedCount === 0} class:warn={model.outboundQueue.signingPausedCount > 0}>
                IMMEDIATE
              </span>
              <div class="if-ob-stage-metrics">
                <span>Amount <strong>{formatUsd(model.outboundQueue.totalUsd)}</strong></span>
                <span class="if-bar-sep">|</span>
                <span>Count <strong>{number.format(model.outboundQueue.count)}</strong></span>
              </div>
            </div>

            {#if model.outboundQueue.byMemo.length > 0}
              <div class="if-ob-memo-strip">
                {#each model.outboundQueue.byMemo as memoItem}
                  <span class="if-badge {memoTone(memoItem.type)} mini">
                    {memoItem.type} · {number.format(memoItem.count)}
                  </span>
                {/each}
                {#if model.outboundQueue.signingPausedCount > 0}
                  <span class="if-ob-pause-note tone-warn">
                    {number.format(model.outboundQueue.signingPausedCount)} behind signing halt
                  </span>
                {/if}
              </div>
            {/if}
          </div>

          {#if model.outboundByAsset.length === 0}
            <div class="if-empty clean"><span>✓</span>No scheduled or ongoing outbounds.</div>
          {:else}
            <div class="if-ob-asset-list">
              {#each model.outboundByAsset as group (group.key)}
                {@const showAllItems = Boolean(outboundAssetShowAll[group.key])}
                {@const visibleItems = showAllItems ? group.items : group.items.slice(0, OUTBOUND_ITEMS_PREVIEW)}
                <details
                  class="if-ob-asset"
                  class:asset-warn={group.signingHalted && group.immediateCount > 0}
                  open={isOutboundAssetOpen(group.key, model.outboundByAsset.length)}
                  on:toggle={(event) => handleOutboundAssetToggle(group.key, event)}
                >
                  <summary>
                    <div class="if-ob-asset-top">
                      <div class="if-ob-asset-left" title={group.asset.raw}>
                        <img class="if-ob-coin-icon" src={resolveCoinLogo(group.asset)} alt="" aria-hidden="true" />
                        <strong class="if-amt-strong">{formatAmount(group.totalAmount)}</strong>
                        <span class="if-asset-name">{group.asset.label}</span>
                        <span class="if-ob-usd">— {formatUsd(group.totalUsd)}</span>
                      </div>
                      <div class="if-ob-asset-right">
                        {#if group.scheduledCount > 0}
                          <span class="if-count-pill info" title={`${group.scheduledCount} security-delayed scheduled`}>
                            {number.format(group.scheduledCount)}
                          </span>
                        {/if}
                        {#if group.immediateCount > 0}
                          <span
                            class="if-count-pill"
                            class:warn={group.signingHalted}
                            class:ok={!group.signingHalted}
                            title={group.signingHalted
                              ? `${group.immediateCount} immediate outbounds waiting on ${group.chain} signing halt`
                              : `${group.immediateCount} immediate outbounds signing`}
                          >
                            {number.format(group.immediateCount)}
                          </span>
                        {/if}
                        <span class="if-chevron" aria-hidden="true"></span>
                      </div>
                    </div>

                    {#if group.signingHalted && group.immediateCount > 0}
                      <div class="if-ob-alert warn">
                        {number.format(group.immediateCount)} outbound{group.immediateCount === 1 ? '' : 's'} queued behind {group.chain} signing halt
                        · {group.memoBreakdown.map((m) => `${m.type}:${m.count}`).join(' ')}
                      </div>
                    {:else if group.scheduledCount > 0 && group.soonestScheduledEtaSeconds !== null}
                      <div class="if-ob-alert info">
                        Next scheduled release in <strong aria-live="off">{liveCountdown(group.soonestScheduledEtaSeconds)}</strong>
                        {#if group.immediateCount > 0}
                          · {number.format(group.immediateCount)} signing now
                        {/if}
                      </div>
                    {/if}
                  </summary>

                  <div class="if-ob-items">
                    {#each visibleItems as item (item.renderKey)}
                      <div class="if-ob-item">
                        <div class="if-ob-item-top">
                          <div class="if-ob-item-left">
                            {#if item.inHash}
                              <a class="if-tx" href={txUrl(item.inHash)} target="_blank" rel="noopener noreferrer" title={item.inHash}>
                                {shortHash(item.inHash, 6, 4)} <span>↗</span>
                              </a>
                            {:else}
                              <span class="if-dim" title={item.memo}>{item.memoType}</span>
                            {/if}
                            <span class="if-badge {memoTone(item.memoType)} mini">{item.memoType}</span>
                            {#if item.queueKind === 'scheduled'}
                              <span class="if-badge info mini">SCHED</span>
                            {/if}
                          </div>
                          <div class="if-ob-item-right">
                            <strong>{formatUsd(item.valueUsd)}</strong>
                            <span>{formatAmount(item.amount)} {item.asset.ticker}</span>
                          </div>
                        </div>

                        <div class="if-ob-item-sub">
                          <span title={`Vault ${item.vaultPubKey} · To ${item.toAddress}`}>
                            vault {item.vaultShort} · to {shortHash(item.toAddress, 6, 4)}
                          </span>
                          {#if item.queueKind === 'scheduled'}
                            <span class="tone-info" aria-live="off">
                              release {liveCountdown(item.etaSeconds)} · #{number.format(item.releaseHeight)}
                            </span>
                          {:else}
                            <span
                              class:tone-warn={item.status === 'signing_paused' || item.status === 'delayed'}
                              class:tone-info={item.status === 'scheduled_retry'}
                              class:tone-ok={item.status === 'signing'}
                            >
                              {outboundStatusLabel(item)}{item.targetHeight > 0 ? ` · #${number.format(item.targetHeight)}` : ''}
                            </span>
                          {/if}
                        </div>
                      </div>
                    {/each}

                    {#if group.items.length > OUTBOUND_ITEMS_PREVIEW}
                      <div class="if-ob-more">
                        <button
                          type="button"
                          class="if-more-btn"
                          on:click={() => toggleOutboundAssetShowAll(group.key)}
                        >
                          {#if showAllItems}
                            [-] show first {OUTBOUND_ITEMS_PREVIEW}
                          {:else}
                            [+] show all {number.format(group.items.length)} {group.asset.label} outbounds
                          {/if}
                        </button>
                      </div>
                    {/if}
                  </div>
                </details>
              {/each}
            </div>
          {/if}
        </div>
      </section>
    </div>

    <!-- =================================================================
         TSS BLAME (FULL WIDTH)
         ================================================================= -->
    <section class="if-block" aria-labelledby="if-blame-title">
      <div class="if-block-title">
        <h3 id="if-blame-title"><span>▌</span> Keysign &amp; Keygen TSS Blame</h3>
        <div class="if-title-meta">
          <div class="if-seg" role="group" aria-label="TSS blame window">
            <button
              type="button"
              class:active={blameScope === 'since_churn'}
              on:click={() => { blameScope = 'since_churn'; showAllBlame = false; }}
            >SINCE CHURN ({number.format(model.tssBlame.nodesWithAnySinceChurn)})</button>
            <button
              type="button"
              class:active={blameScope === 'all_time'}
              on:click={() => { blameScope = 'all_time'; showAllBlame = false; }}
            >ALL-TIME ({number.format(model.tssBlame.allTimeRows.length)})</button>
          </div>
        </div>
      </div>

      <div class="if-summary-strip">
        <span class="if-meta-sub">
          Keysign blame since churn:
          <strong class:tone-warn={model.tssBlame.totalKeysignSinceChurn > 0}>{number.format(model.tssBlame.totalKeysignSinceChurn)}</strong>
          across <strong>{number.format(model.tssBlame.nodesWithKeysignSinceChurn)}</strong>/{number.format(model.tssBlame.totalNodes)} nodes
        </span>
        <span class="if-meta-sub">
          Keygen blame since churn:
          <strong class:tone-warn={model.tssBlame.totalKeygenSinceChurn > 0}>{number.format(model.tssBlame.totalKeygenSinceChurn)}</strong>
          across <strong>{number.format(model.tssBlame.nodesWithKeygenSinceChurn)}</strong> nodes
        </span>
      </div>

      {#if activeBlameRows.length === 0}
        <div class="if-empty clean">
          <span>✓</span>
          {blameScope === 'since_churn'
            ? 'No nodes have accrued TSS keysign or keygen blame since the last churn.'
            : 'No nodes have recorded TSS blame.'}
        </div>
      {:else}
        <div class="if-table-wrap">
          <table class="if-table">
            <thead>
              <tr>
                <th>Node</th>
                <th>Operator</th>
                <th class="num">Keysign (Churn)</th>
                <th class="num">Keygen (Churn)</th>
                <th class="num">Keysign (Total)</th>
                <th class="num">Keygen (Total)</th>
              </tr>
            </thead>
            <tbody>
              {#each visibleBlameRows as row (row.nodeAddress)}
                <tr class:row-warn={row.totalSinceChurn >= 5}>
                  <td><strong class="if-strong" title={row.nodeAddress}>{row.nodeShort}</strong></td>
                  <td><span class="if-mono-val" title={row.operatorAddress}>{row.operatorShort}</span></td>
                  <td class="num">
                    <strong class:tone-warn={row.keysignSinceChurn > 0} class:tone-err={row.keysignSinceChurn >= 5}>
                      {number.format(row.keysignSinceChurn)}
                    </strong>
                  </td>
                  <td class="num">
                    <strong class:tone-warn={row.keygenSinceChurn > 0}>
                      {number.format(row.keygenSinceChurn)}
                    </strong>
                  </td>
                  <td class="num"><span class="if-mono-val">{number.format(row.keysignTotal)}</span></td>
                  <td class="num"><span class="if-mono-val">{number.format(row.keygenTotal)}</span></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        {#if activeBlameRows.length > BLAME_PAGE_SIZE}
          <div class="if-table-foot">
            <button type="button" class="if-more-btn" on:click={() => (showAllBlame = !showAllBlame)}>
              {#if showAllBlame}
                [-] show top {BLAME_PAGE_SIZE}
              {:else}
                [+] show all {number.format(activeBlameRows.length)} blamed nodes
              {/if}
            </button>
          </div>
        {/if}
      {/if}
    </section>

    <div class="if-source-line">
      <span><i></i> LIVE THORNODE QUEUES</span>
      refreshes every 15s while open {refreshing ? '· syncing…' : ''}
      {#if fetchedAtMs}
        <em>updated {formatLocalDateTime(new Date(fetchedAtMs), { year: undefined })}</em>
      {/if}
    </div>
  {/if}
</div>

<style>
  .in-flight-root {
    font-family: var(--term-font-mono, 'JetBrains Mono', monospace);
    font-variant-numeric: tabular-nums;
  }

  .if-loading,
  .if-alert {
    margin-bottom: 16px;
    padding: 12px 14px;
    border: 1px solid var(--term-border, #1a1a1a);
    background: var(--term-surface, #0a0a0a);
    color: var(--term-text-2);
    font-size: 11px;
    line-height: 1.5;
  }
  .if-loading span { margin-right: 10px; color: var(--term-accent, #18e078); }
  .if-alert span { margin-right: 10px; font-weight: 800; }
  .if-alert.err { border-left: 2px solid var(--term-error); }
  .if-alert.err span { color: var(--term-error); }
  .if-alert.warn { border-left: 2px solid var(--term-amber); }
  .if-alert.warn span { color: var(--term-amber); }

  /* KPI Summary Strip */
  .if-kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    margin-bottom: 16px;
    border: 1px solid var(--term-border, #1a1a1a);
    background: var(--term-surface, #0a0a0a);
  }
  .if-kpi {
    position: relative;
    min-height: 90px;
    padding: 13px 16px;
    border-right: 1px solid var(--term-border, #1a1a1a);
  }
  .if-kpi:last-child { border-right: 0; }
  .if-kpi-index {
    position: absolute;
    top: 11px;
    right: 13px;
    color: var(--term-accent, #18e078);
    font-size: 10px;
    font-weight: 600;
  }
  .if-kpi-label {
    display: block;
    padding-right: 22px;
    color: var(--term-text-3);
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: .11em;
    text-transform: uppercase;
  }
  .if-kpi strong {
    display: block;
    margin: 13px 0 4px;
    color: var(--term-text, #fff);
    font-size: 20px;
    font-weight: 800;
    line-height: 1.1;
  }
  .kpi-slash { color: var(--term-text-5); font-weight: 600; }
  .kpi-unit { color: var(--term-text-3); font-size: 12px; font-weight: 600; text-transform: uppercase; }
  .if-kpi small {
    display: block;
    color: var(--term-text-4);
    font-size: 11px;
    line-height: 1.4;
  }
  .if-kpi small em { font-style: normal; font-weight: 700; }

  .tone-ok { color: var(--term-accent, #18e078) !important; }
  .tone-warn { color: var(--term-amber, #f2be36) !important; }
  .tone-err { color: var(--term-error, #ff6b78) !important; }
  .tone-info { color: var(--term-info, #78b0ff) !important; }

  /* Primary 2-column Swaps | Outbounds Row */
  .if-main-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
    margin-bottom: 16px;
    align-items: start;
  }

  .if-block {
    margin-bottom: 16px;
    border: 1px solid var(--term-border, #1a1a1a);
    background: var(--term-surface, #0a0a0a);
    min-width: 0;
  }
  .if-block.block-warn { border-color: rgba(242, 190, 54, .32); }
  .if-panel {
    display: flex;
    flex-direction: column;
    margin-bottom: 0;
  }
  .if-panel-body {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
  }

  /* Panel Tab Header (thorchain.net style in BooneTools terminal tokens) */
  .if-panel-tabs {
    display: flex;
    align-items: stretch;
    gap: 4px;
    min-height: 44px;
    padding: 0 14px;
    border-bottom: 1px solid var(--term-border, #1a1a1a);
    background: #080808;
  }
  .if-panel-tab {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    margin: 0;
    padding: 11px 10px 10px 4px;
    border: 0;
    border-bottom: 2px solid transparent;
    border-radius: 0;
    background: transparent;
    color: var(--term-text-4);
    font: 700 12px/1.2 'JetBrains Mono', monospace;
    letter-spacing: .04em;
    cursor: pointer;
    white-space: nowrap;
  }
  .if-panel-tab.static-tab {
    cursor: default;
  }
  .if-panel-tab:not(.static-tab):hover { color: var(--term-text); }
  .if-panel-tab.active {
    color: var(--term-text, #fff);
    border-bottom-color: var(--term-accent, #18e078);
  }
  .if-panel-tab .tab-count {
    padding: 1px 5px;
    border: 1px solid #222;
    color: var(--term-text-4);
    font-size: 10px;
    font-weight: 700;
  }
  .if-panel-tab.active .tab-count {
    border-color: rgba(24, 224, 120, .35);
    color: var(--term-accent, #18e078);
    background: rgba(24, 224, 120, .06);
  }
  .if-live-dot {
    width: 7px;
    height: 7px;
    margin: auto 0 auto auto;
    border-radius: 50%;
    background: var(--term-accent, #18e078);
    box-shadow: 0 0 6px rgba(24, 224, 120, .45);
    flex-shrink: 0;
  }
  .if-live-dot.warn {
    background: var(--term-amber, #f2be36);
    box-shadow: 0 0 6px rgba(242, 190, 54, .4);
  }

  /* Summary Totals Bar (Swaps Panel) */
  .if-totals-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--term-border-faint, #111);
    background: #070707;
  }
  .if-total-item {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    font-size: 11px;
  }
  .if-total-item span { color: var(--term-text-4); }
  .if-total-item strong { color: var(--term-text, #fff); font-size: 12px; font-weight: 800; }
  .if-bar-cnt {
    font-style: normal;
    color: var(--term-text-4);
    font-size: 10.5px;
    font-weight: 600;
  }
  .if-rapid-count {
    font-style: normal;
    color: var(--term-info, #78b0ff);
    font-size: 10.5px;
    font-weight: 700;
  }
  .bar-right { margin-left: auto; }
  .if-bar-sep { color: #2a2a2a; }
  .bar-seg { margin-left: auto; }

  /* Swap Card-Rows (10 per page) */
  .if-swap-list {
    display: flex;
    flex-direction: column;
  }
  .if-swap-item {
    padding: 10px 14px;
    border-bottom: 1px solid var(--term-border-faint, #111);
  }
  .if-swap-item:last-child { border-bottom: 0; }
  .if-swap-item:hover { background: #0d0d0d; }
  .if-swap-item.item-warn { background: rgba(242, 190, 54, .018); }
  .if-swap-item.item-streaming { background: rgba(24, 224, 120, .02); }

  .if-swap-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .if-swap-route {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    min-width: 0;
    font-size: 11px;
    line-height: 1.35;
  }
  .if-asset-token {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
  }
  .if-coin-icon {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    object-fit: contain;
    flex-shrink: 0;
  }
  .if-ob-coin-icon {
    width: 18px;
    height: 18px;
    border-radius: 50%;
    object-fit: contain;
    flex-shrink: 0;
  }
  .if-amt { color: var(--term-text, #fff); font-weight: 700; }
  .if-swap-route strong { color: var(--term-text-2); font-weight: 700; }
  .if-arrow { color: var(--term-text-5); }

  .if-swap-right {
    display: inline-flex;
    align-items: baseline;
    gap: 8px;
    flex-shrink: 0;
    white-space: nowrap;
  }
  .if-usd { color: var(--term-text, #fff); font-size: 11px; font-weight: 800; }

  .if-prog-row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 6px;
  }
  .if-prog-bar {
    flex: 1;
    height: 3px;
    background: #1a1a1a;
  }
  .if-prog-bar i {
    display: block;
    height: 100%;
    background: var(--term-accent, #18e078);
  }
  .if-prog-bar i.warn { background: var(--term-amber, #f2be36); }
  .if-prog-pct {
    color: var(--term-text-2);
    font-size: 10.5px;
    font-weight: 700;
    white-space: nowrap;
  }
  .if-prog-cnt {
    color: var(--term-text-5);
    font-size: 10px;
    white-space: nowrap;
  }

  .if-swap-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-top: 5px;
    color: var(--term-text-5);
    font-size: 10px;
  }
  .if-swap-meta-left {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .if-eta-inline { color: var(--term-accent, #18e078); font-weight: 600; }

  /* Outbounds Panel: Stacked Scheduled -> Immediate Flow */
  .if-ob-flow {
    padding: 12px 14px;
    border-bottom: 1px solid var(--term-border, #1a1a1a);
    background: #070707;
  }
  .if-ob-stage {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 9px 12px;
    border: 1px solid var(--term-border, #1a1a1a);
    background: #0a0a0a;
  }
  .if-ob-stage.scheduled { border-left: 2px solid var(--term-info, #78b0ff); }
  .if-ob-stage.immediate { border-left: 2px solid var(--term-accent, #18e078); }
  .if-ob-stage.immediate.has-paused { border-left-color: var(--term-amber, #f2be36); }
  .if-ob-stage-metrics {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 8px;
    color: var(--term-text-4);
    font-size: 11px;
  }
  .if-ob-stage-metrics strong { color: var(--term-text, #fff); font-size: 12px; font-weight: 800; }
  .if-ob-arrow {
    display: flex;
    justify-content: center;
    margin: -5px 0;
    position: relative;
    z-index: 1;
  }
  .if-ob-arrow span {
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border: 1px solid rgba(24, 224, 120, .4);
    background: #080808;
    color: var(--term-accent, #18e078);
    font-size: 11px;
    font-weight: 800;
    line-height: 1;
  }
  .if-ob-memo-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-top: 9px;
  }
  .if-ob-pause-note {
    margin-left: auto;
    font-size: 10px;
    font-weight: 700;
  }

  /* Outbounds Asset Accordions */
  .if-ob-asset-list {
    display: flex;
    flex-direction: column;
  }
  .if-ob-asset {
    border-bottom: 1px solid var(--term-border-faint, #111);
  }
  .if-ob-asset:last-child { border-bottom: 0; }
  .if-ob-asset.asset-warn { background: rgba(242, 190, 54, .015); }
  .if-ob-asset summary {
    padding: 10px 14px;
    cursor: pointer;
    list-style: none;
  }
  .if-ob-asset summary::-webkit-details-marker { display: none; }
  .if-ob-asset summary:hover { background: #0d0d0d; }
  .if-ob-asset-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .if-ob-asset-left {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .if-amt-strong { color: var(--term-text, #fff); font-size: 12px; font-weight: 800; }
  .if-asset-name { color: var(--term-text-3); font-size: 11px; font-weight: 600; }
  .if-ob-usd { color: var(--term-text-2); font-size: 11px; font-weight: 700; }

  .if-ob-asset-right {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .if-count-pill {
    min-width: 22px;
    padding: 1px 6px;
    border: 1px solid #2a2a2a;
    font-size: 10.5px;
    font-weight: 800;
    text-align: center;
  }
  .if-count-pill.info {
    border-color: rgba(120, 176, 255, .45);
    background: rgba(120, 176, 255, .14);
    color: var(--term-info, #78b0ff);
  }
  .if-count-pill.ok {
    border-color: rgba(24, 224, 120, .45);
    background: rgba(24, 224, 120, .14);
    color: var(--term-accent, #18e078);
  }
  .if-count-pill.warn {
    border-color: rgba(242, 190, 54, .45);
    background: rgba(242, 190, 54, .12);
    color: var(--term-amber, #f2be36);
  }
  .if-chevron::before {
    content: '[+]';
    color: var(--term-text-4);
    font-size: 10px;
    font-weight: 700;
  }
  .if-ob-asset[open] .if-chevron::before {
    content: '[-]';
    color: var(--term-accent, #18e078);
  }

  .if-ob-alert {
    margin-top: 7px;
    padding: 5px 8px;
    border: 1px solid var(--term-border, #1a1a1a);
    font-size: 10px;
    line-height: 1.4;
  }
  .if-ob-alert.warn {
    border-color: rgba(242, 190, 54, .3);
    background: rgba(242, 190, 54, .05);
    color: var(--term-amber, #f2be36);
  }
  .if-ob-alert.info {
    border-color: rgba(120, 176, 255, .28);
    background: rgba(120, 176, 255, .05);
    color: var(--term-info, #78b0ff);
  }

  .if-ob-items {
    border-top: 1px solid var(--term-border, #1a1a1a);
    background: #070707;
  }
  .if-ob-item {
    padding: 8px 14px;
    border-bottom: 1px solid var(--term-border-faint, #111);
  }
  .if-ob-item:last-child { border-bottom: 0; }
  .if-ob-item:hover { background: #0c0c0c; }
  .if-ob-item-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .if-ob-item-left {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
  }
  .if-ob-item-right {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    font-size: 10.5px;
    white-space: nowrap;
  }
  .if-ob-item-right strong { color: var(--term-text, #fff); font-weight: 700; }
  .if-ob-item-right span { color: var(--term-text-4); }
  .if-ob-item-sub {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-top: 3px;
    color: var(--term-text-5);
    font-size: 10px;
  }
  .if-ob-more {
    padding: 8px 14px;
    border-top: 1px solid var(--term-border-faint, #111);
    background: #080808;
  }

  /* Shared Block Header (TSS Blame) */
  .if-block-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 40px;
    padding: 7px 14px;
    border-bottom: 1px solid var(--term-border, #1a1a1a);
  }
  .if-block-title h3 {
    margin: 0;
    color: var(--term-text-2);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: .07em;
    text-transform: uppercase;
  }
  .if-block-title h3 span { color: var(--term-accent, #18e078); margin-right: 4px; }
  .if-title-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 7px;
  }
  .if-meta-sub { color: var(--term-text-4); font-size: 11px; }
  .if-meta-sub strong { color: var(--term-text-body); }

  /* Badges & Tags */
  .if-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border: 1px solid var(--term-border, #1a1a1a);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: .06em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .if-badge.mini {
    padding: 0 4px;
    font-size: 8.5px;
    line-height: 1.45;
  }
  .if-badge.ok { border-color: rgba(24, 224, 120, .35); color: var(--term-accent, #18e078); background: rgba(24, 224, 120, .06); }
  .if-badge.warn { border-color: rgba(242, 190, 54, .38); color: var(--term-amber, #f2be36); background: rgba(242, 190, 54, .06); }
  .if-badge.err { border-color: rgba(255, 107, 120, .4); color: var(--term-error, #ff6b78); background: rgba(255, 107, 120, .08); }
  .if-badge.info { border-color: rgba(120, 176, 255, .38); color: var(--term-info, #78b0ff); background: rgba(120, 176, 255, .07); }

  .if-kind-tag {
    padding: 0 4px;
    border: 1px solid #262626;
    color: var(--term-text-4);
    font-size: 8.5px;
    font-weight: 700;
    letter-spacing: .05em;
    line-height: 1.45;
  }

  .if-fail-pill {
    display: inline-block;
    padding: 0 5px;
    border: 1px solid rgba(242, 190, 54, .4);
    color: var(--term-amber, #f2be36);
    background: rgba(242, 190, 54, .07);
    font-size: 9px;
    font-weight: 700;
    line-height: 1.5;
    cursor: help;
  }

  /* Segmented Control */
  .if-seg {
    display: inline-flex;
    border: 1px solid var(--term-border, #1a1a1a);
  }
  .if-seg button {
    padding: 3px 8px;
    border: 0;
    border-right: 1px solid var(--term-border, #1a1a1a);
    border-radius: 0;
    background: #080808;
    color: var(--term-text-4);
    font: 700 10px/1.2 'JetBrains Mono', monospace;
    letter-spacing: .05em;
    cursor: pointer;
  }
  .if-seg button:last-child { border-right: 0; }
  .if-seg button:hover { color: var(--term-text); }
  .if-seg button.active {
    background: var(--term-accent-soft, rgba(24, 224, 120, .1));
    color: var(--term-accent, #18e078);
  }

  /* Pair Chips & Summary Strips */
  .if-chip-strip,
  .if-summary-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    padding: 8px 14px;
    border-bottom: 1px solid var(--term-border-faint, #111);
    background: #070707;
  }
  .if-chip-label {
    color: var(--term-text-5);
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: .1em;
  }
  .if-pair-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 6px;
    border: 1px solid var(--term-border, #1a1a1a);
    border-radius: 0;
    background: #0b0b0b;
    color: var(--term-text-2);
    font: 600 10px/1.3 'JetBrains Mono', monospace;
    cursor: pointer;
  }
  .if-pair-chip:hover { border-color: #333; color: #fff; }
  .if-pair-chip.selected {
    border-color: var(--term-accent, #18e078);
    background: var(--term-accent-soft, rgba(24, 224, 120, .1));
    color: #fff;
  }
  .if-pair-chip em { font-style: normal; color: var(--term-text-4); }
  .if-pair-chip strong { color: var(--term-accent, #18e078); }
  .if-clear-chip {
    padding: 2px 6px;
    border: 1px solid rgba(255, 107, 120, .35);
    border-radius: 0;
    background: transparent;
    color: var(--term-error, #ff6b78);
    font: 700 10px/1.3 'JetBrains Mono', monospace;
    cursor: pointer;
  }

  /* Links & Misc */
  .if-tx {
    color: var(--term-accent, #18e078);
    font-size: 10.5px;
    font-weight: 600;
    text-decoration: none;
    white-space: nowrap;
  }
  .if-tx span { opacity: .8; }
  .if-tx:hover { color: #fff; text-decoration: underline; }
  .if-dim { color: var(--term-text-5); font-size: 10px; }
  .if-strong { color: var(--term-text, #fff); font-weight: 700; white-space: nowrap; }
  .if-mono-val { color: var(--term-text-2); white-space: nowrap; }

  /* Full-width TSS Blame Table */
  .if-table-wrap { overflow-x: auto; }
  .if-table {
    width: 100%;
    min-width: 640px;
    border-collapse: collapse;
    font-family: 'JetBrains Mono', monospace;
  }
  .if-table th {
    padding: 8px 13px;
    background: #080808;
    color: var(--term-text-4);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: .09em;
    text-align: left;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .if-table th.num,
  .if-table td.num { text-align: right; }
  .if-table td {
    padding: 8px 13px;
    border-top: 1px solid var(--term-border-faint, #111);
    color: var(--term-text-2);
    font-size: 11px;
    line-height: 1.4;
    vertical-align: middle;
  }
  .if-table tbody tr:hover { background: #0d0d0d; }
  .if-table tbody tr.row-warn { background: rgba(242, 190, 54, .025); }

  /* Pagination Footer */
  .if-table-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: auto;
    padding: 8px 14px;
    border-top: 1px solid var(--term-border-faint, #111);
    background: #080808;
  }
  .if-foot-count { color: var(--term-text-4); font-size: 10.5px; }
  .if-pager {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .if-page-num {
    color: var(--term-text-3);
    font-size: 10.5px;
    font-weight: 700;
    min-width: 38px;
    text-align: center;
  }
  .if-more-btn {
    padding: 3px 8px;
    border: 1px solid var(--term-border, #1a1a1a);
    border-radius: 0;
    background: transparent;
    color: var(--term-text-2);
    font: 600 10px/1.3 'JetBrains Mono', monospace;
    cursor: pointer;
  }
  .if-more-btn:hover:not(:disabled) { border-color: var(--term-accent, #18e078); color: var(--term-accent, #18e078); }
  .if-more-btn:disabled { opacity: .35; cursor: not-allowed; }

  .if-empty {
    margin: 12px 14px;
    padding: 10px 12px;
    border: 1px solid var(--term-border-faint, #111);
    background: #080808;
    color: var(--term-text-3);
    font-size: 11px;
  }
  .if-empty.clean span { margin-right: 8px; color: var(--term-accent, #18e078); font-weight: 800; }

  .if-source-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 14px;
    color: var(--term-text-5);
    font-size: 11px;
  }
  .if-source-line > span { color: var(--term-accent, #18e078); font-weight: 600; }
  .if-source-line i {
    display: inline-block;
    width: 5px;
    height: 5px;
    margin-right: 4px;
    border-radius: 50%;
    background: var(--term-accent, #18e078);
  }
  .if-source-line em { margin-left: auto; color: var(--term-text-4); font-style: normal; }

  @container status-dash (max-width: 860px) {
    .if-main-grid { grid-template-columns: 1fr; }
  }

  @container status-dash (max-width: 680px) {
    .if-kpi-grid { grid-template-columns: repeat(2, 1fr); }
    .if-kpi:nth-child(2) { border-right: 0; }
    .if-kpi:nth-child(-n + 2) { border-bottom: 1px solid var(--term-border, #1a1a1a); }
  }

  @container status-dash (max-width: 520px) {
    .if-kpi strong { font-size: 17px; }
    .if-source-line em { width: 100%; margin-left: 0; }
  }
</style>
