<script>
  import { onDestroy, onMount } from 'svelte';
  import { fetchAffiliateBucketSwaps } from './api.js';
  import { formatAffBps, formatAffCount, formatAffRune, formatAffUsd } from './model.js';
  import { formatLocalDateTime } from '../utils/datetime.js';

  export let affiliateId = '';
  export let affiliateName = '';
  export let mode = 'brand';
  export let period = 'day';
  export let start = '';
  export let endDay = '';
  export let refreshKey = '';
  export let onClose = () => {};

  let detail = null;
  let loading = true;
  let refreshing = false;
  let error = '';
  let showMethod = false;
  let controller;
  let sequence = 0;
  let destroyed = false;
  let lastRefreshKey = '';

  $: resolvedEndDay = detail?.end_day || endDay;
  $: periodHeading = period === 'week'
    ? `WEEK ${start}${resolvedEndDay ? ` → ${resolvedEndDay}` : ''}`
    : period === 'month'
      ? `MONTH ${start}`
      : start;
  $: periodKindLabel = period === 'week'
    ? 'UTC week (Mon–Sun)'
    : period === 'month'
      ? 'UTC month'
      : 'UTC day';
  $: sourceLabel = detail?.source === 'thorchain-block-swaps'
    ? 'FINALIZED BLOCKS'
    : detail?.source === 'hybrid-ws+midgard'
      ? 'FINALIZED BLOCKS + MIDGARD'
      : 'MIDGARD ACTIONS';

  function assetLabel(value) {
    const clean = String(value || '').trim();
    return clean ? clean.split('-')[0] : '';
  }

  function shortTx(txId) {
    const clean = String(txId || '').trim();
    return clean.length > 16 ? `${clean.slice(0, 8)}…${clean.slice(-6)}` : (clean || '—');
  }

  function swapPairLabel(row) {
    const input = assetLabel(row?.input_asset);
    const output = assetLabel(row?.output_asset);
    if (input && output) return { input, output };
    if (input) return { input, output: '?' };
    return null;
  }

  function formatUtcTime(value) {
    return value ? formatLocalDateTime(value, { year: undefined, timeZone: 'UTC' }) : '—';
  }

  async function load(forceRefresh = false, silent = false) {
    const id = ++sequence;
    controller?.abort();
    controller = new AbortController();
    if (!silent) {
      if (!detail) loading = true;
      else refreshing = true;
      error = '';
    } else {
      refreshing = true;
    }
    try {
      const result = await fetchAffiliateBucketSwaps(affiliateId, {
        mode,
        period,
        start,
        forceRefresh,
        signal: controller.signal
      });
      if (destroyed || id !== sequence) return;
      detail = result;
      error = '';
    } catch (failure) {
      if (!destroyed && id === sequence && failure?.name !== 'AbortError') {
        error = failure?.message || 'Top swaps could not be loaded for this bucket';
      }
    } finally {
      if (!destroyed && id === sequence) {
        loading = false;
        refreshing = false;
      }
    }
  }

  $: if (refreshKey && refreshKey !== lastRefreshKey) {
    const shouldRefresh = Boolean(lastRefreshKey) && Boolean(detail?.partial);
    lastRefreshKey = refreshKey;
    if (shouldRefresh) void load(true, true);
  }

  onMount(() => {
    lastRefreshKey = refreshKey;
    void load(false, false);
  });

  onDestroy(() => {
    destroyed = true;
    sequence += 1;
    controller?.abort();
  });
</script>

<section
  class="swap-drilldown"
  aria-label={`Top 10 swaps by TC fee for ${affiliateName || affiliateId} in ${periodHeading}`}
  aria-busy={loading || refreshing}
>
  <header>
    <h4>
      <span class="marker" aria-hidden="true">▌</span>
      {(affiliateName || affiliateId).toUpperCase()} · {periodHeading}
      <span class="muted">· UTC{detail?.partial ? ' · IN PROGRESS' : ''}</span>
    </h4>
    <div class="header-actions">
      <button type="button" on:click={() => load(true, false)} disabled={loading || refreshing} title="Reload swaps for this bucket">
        [R] REFRESH
      </button>
      <button type="button" on:click={onClose} aria-label="Close bucket swap drilldown">[×] CLOSE</button>
    </div>
  </header>

  <p class="status-line" role="status">
    {#if error}
      <span class="err">{error}</span>
      <button type="button" class="inline-retry" on:click={() => load(true, false)}>[R] RETRY</button>
    {:else if loading && !detail}
      ▓░░░░ SCANNING {periodKindLabel.toUpperCase()} SWAPS FOR {(affiliateName || affiliateId).toUpperCase()}…
    {:else if detail}
      {periodKindLabel} · {formatUtcTime(detail.window_from)} → {formatUtcTime(detail.window_to)}
      · {sourceLabel}
      · {formatAffCount(detail.scanned_swaps)} {detail.scanned_swaps === 1 ? 'SWAP' : 'SWAPS'} RANKED{refreshing ? ' · REFRESHING…' : ''}
    {/if}
  </p>

  {#if detail?.partial_scan}
    <p class="warning">
      HIGH-VOLUME BUCKET · Ranked from the latest {formatAffCount(detail.scanned_swaps)}{detail.expected_swaps > detail.scanned_swaps ? ` of ~${formatAffCount(detail.expected_swaps)}` : ''} swaps checked ({detail.pages} Midgard pages){detail.earliest_scanned_at ? ` back to ${formatUtcTime(detail.earliest_scanned_at)}` : ''}.{period !== 'day' ? ' Switch to [D] for full single-day ranking.' : ''}
    </p>
  {/if}

  <div class="table-title">
    <span>TOP 10 SWAPS BY TC FEE</span>
    <span class="muted">THORCHAIN LIQUIDITY FEES · USD</span>
  </div>

  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users need to scroll the table.) -->
  <div class="table-scroll" tabindex="0" role="region" aria-label="Top ten affiliate swaps by THORChain liquidity fee">
    <table>
      <thead>
        <tr>
          <th scope="col">#</th>
          <th scope="col">SWAP</th>
          <th scope="col" class="num">VALUE</th>
          <th scope="col" class="num">TC FEE</th>
          <th scope="col" class="num">TC BPS</th>
          <th scope="col" class="num">AFF FEE</th>
        </tr>
      </thead>
      <tbody>
        {#each detail?.swaps || [] as row, index (row.tx_id)}
          {@const pair = swapPairLabel(row)}
          <tr>
            <td class="rank">{String(index + 1).padStart(2, '0')}</td>
            <th scope="row" title={`${row.input_asset || '?'} → ${row.output_asset || '?'} · ${row.tx_id}`}>
              <a
                href={`https://thorchain.net/tx/${encodeURIComponent(row.tx_id)}`}
                target="_blank"
                rel="noreferrer"
              >
                {#if pair}
                  {pair.input} <span class="muted">→</span> {pair.output}
                {:else}
                  {shortTx(row.tx_id)}
                {/if}
              </a>
              <span class="swap-meta">
                {#if row.streaming}<span class="tag">STREAM</span>{/if}
                {#if row.affiliate_route}<span class="tag route">{row.affiliate_route}</span>{/if}
                <small>{formatUtcTime(row.timestamp)}</small>
              </span>
            </th>
            <td class="num val">{formatAffUsd(row.volume_usd)}</td>
            <td class="num amber">
              {formatAffUsd(row.tc_fee_usd)}
              {#if row.tc_fee_rune != null}<small>{formatAffRune(row.tc_fee_rune)}</small>{/if}
            </td>
            <td class="num muted">{row.tc_fee_bps != null ? formatAffBps(row.tc_fee_bps) : '—'}</td>
            <td class="num accent">
              {#if row.affiliate_fee_usd > 0}
                {formatAffUsd(row.affiliate_fee_usd)}
                {#if row.affiliate_fee_bps > 0}<small>{formatAffBps(row.affiliate_fee_bps)}</small>{/if}
              {:else}
                <span class="muted">—</span>
              {/if}
            </td>
          </tr>
        {:else}
          <tr>
            <td colspan="6" class="empty">
              {#if loading}
                Loading top swaps for {periodHeading}…
              {:else if error}
                Swap ranking unavailable for this bucket.
              {:else}
                No completed swaps found for {(affiliateName || affiliateId)} in this {period}.
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>

  <button type="button" class="method-toggle" aria-expanded={showMethod} on:click={() => showMethod = !showMethod}>
    {showMethod ? '[−] METHOD' : '[?] METHOD'}
  </button>
  {#if showMethod}
    <p class="method-note">
      Swaps are ranked by THORChain liquidity fees paid in USD within this {periodKindLabel}. Recent buckets inside the live finalized-block ledger query Postgres directly; historical buckets scan Midgard swap actions filtered by affiliate code(s) and value TC fees using execution or historical UTC daily RUNE/USD prices to match the chart bars.
    </p>
  {/if}
</section>

<style>
  .swap-drilldown {
    margin-top: 16px;
    padding-top: 16px;
    border-top: 1px solid var(--term-border, #1a1a1a);
    font-family: var(--term-font-mono, 'JetBrains Mono', monospace);
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
  }
  h4 {
    margin: 0;
    color: var(--term-text, #ffffff);
    font-size: 12px;
    font-weight: 700;
    letter-spacing: .07em;
  }
  .marker { color: var(--term-accent, #18e078); }
  .muted { color: var(--term-text-3, #888); font-weight: 400; }
  .header-actions { display: flex; align-items: center; gap: 6px; }
  button {
    min-height: 28px;
    padding: 4px 8px;
    border: 1px solid var(--term-border, #1a1a1a);
    border-radius: 0;
    background: transparent;
    color: var(--term-text-2, #d4d4d4);
    font: 600 10px var(--term-font-mono, 'JetBrains Mono', monospace);
    letter-spacing: .06em;
    cursor: pointer;
  }
  button:hover:not(:disabled) {
    border-color: var(--term-accent-edge, rgba(24, 224, 120, .5));
    color: var(--term-accent, #18e078);
  }
  button:disabled { opacity: .4; cursor: default; }
  button:focus-visible, a:focus-visible, .table-scroll:focus-visible {
    outline: 1px solid var(--term-accent, #18e078);
    outline-offset: 2px;
  }
  .status-line {
    margin: 8px 0 0;
    color: var(--term-text-3, #999);
    font-size: 11px;
    line-height: 1.5;
  }
  .err { color: var(--term-error, #ff6b78); }
  .inline-retry { margin-left: 8px; }
  .warning {
    margin: 8px 0 0;
    padding: 7px 10px;
    border-left: 2px solid var(--term-amber, #f2be36);
    background: var(--term-amber-soft, rgba(242, 190, 54, .09));
    color: var(--term-amber, #f2be36);
    font-size: 11px;
    line-height: 1.5;
  }
  .table-title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    margin: 14px 0 8px;
    color: var(--term-text, #ffffff);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: .08em;
  }
  .table-scroll { overflow-x: auto; border: 1px solid var(--term-border-faint, #111); background: var(--term-surface, #0a0a0a); }
  table { width: 100%; min-width: 640px; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
  th, td {
    padding: 9px 10px;
    border-bottom: 1px solid var(--term-border-faint, #111);
    text-align: left;
    white-space: nowrap;
  }
  thead th {
    color: var(--term-text-4, #777);
    background: var(--term-surface-deep, #050505);
    border-bottom: 1px solid var(--term-border, #1a1a1a);
    font-size: 10px;
    font-weight: 600;
    letter-spacing: .08em;
  }
  tbody tr:hover { background: var(--term-surface-hover, #0d0d0d); }
  tbody tr:last-child td, tbody tr:last-child th { border-bottom: 0; }
  .rank { width: 32px; color: var(--term-text-3, #888); }
  .num { text-align: right; }
  .val { color: var(--term-text-2, #e0e0e0); }
  .amber { color: var(--term-amber, #f2be36); font-weight: 600; }
  .accent { color: var(--term-accent, #18e078); font-weight: 600; }
  tbody th { font-weight: 600; color: var(--term-text, #ffffff); }
  a { color: inherit; text-decoration: none; }
  a:hover { color: var(--term-accent, #18e078); text-decoration: underline; text-underline-offset: 3px; }
  .swap-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 3px;
  }
  .tag {
    display: inline-block;
    padding: 1px 4px;
    border: 1px solid var(--term-border, #252525);
    color: var(--term-info, #78b0ff);
    font-size: 9px;
    font-weight: 600;
    letter-spacing: .06em;
  }
  .tag.route { color: var(--term-text-3, #999); }
  td small, .swap-meta small {
    display: block;
    color: var(--term-text-4, #777);
    font-size: 10px;
    font-weight: 400;
  }
  .empty {
    padding: 20px 12px;
    color: var(--term-text-3, #888);
    text-align: center;
    white-space: normal;
  }
  .method-toggle { margin-top: 10px; }
  .method-note {
    margin: 8px 0 0;
    color: var(--term-text-3, #999);
    font-size: 11px;
    line-height: 1.6;
  }
</style>
