<script>
  import { onDestroy, onMount, tick } from 'svelte';
  import { getAssetLogo, getChainLogo } from '$lib/constants/assets';
  import { formatLocalDateTime } from '$lib/utils/datetime';
  import {
    formatCryptoAmount,
    formatUSD,
    formatUSDWithDecimals,
    shortenAddress
  } from '$lib/utils/formatting';
  import { getExplorerUrl } from '$lib/utils/network';
  import { createVisiblePoll } from '$lib/utils/visible-poll';
  import { fetchTreasurySnapshot } from '$lib/treasury/api';
  import { accountKey, filterPositions, treasuryView } from './treasury/positions.js';
  import TerminalAlert from './components/terminal/TerminalAlert.svelte';

  const REFRESH_INTERVAL_MS = 5 * 60_000;
  let loading = true;
  let refreshing = false;
  let error = null;
  let runePrice = 0;
  let sections = [];
  let consolidatedSection = null;
  let snapshotWarning = '';
  let observedAt = null;
  let snapshotStale = false;
  let snapshotPartial = false;
  let scope = '';
  let category = '';
  let search = '';
  let expanded = '';
  let accountsOpen = false;
  let dashboard;
  let positionsWidth = 0;
  let poll = null;
  let activeController = null;
  let destroyed = false;

  function formatUsdValue(value) {
    if (value == null) return 'Unpriced';
    if (!value) return '$0';
    if (value < 0.01) return '<$0.01';
    return value < 100 ? formatUSDWithDecimals(value, 2) : formatUSD(value);
  }

  /**
   * @param {Event} event
   * @param {string} fallbackSrc
   */
  function useImageFallback(event, fallbackSrc) {
    const image = /** @type {HTMLImageElement} */ (event.currentTarget);
    image.onerror = null;
    image.src = fallbackSrc;
  }

  /** @param {Event} event */
  function useCoinFallback(event) {
    useImageFallback(event, '/assets/coins/fallback-logo.svg');
  }

  function formatAmount(value) {
    if (!value) return '0.00';

    const absoluteValue = Math.abs(value);
    if (absoluteValue >= 1000) return formatCryptoAmount(value, 2);
    if (absoluteValue >= 1) return formatCryptoAmount(value, 4);
    if (absoluteValue >= 0.01) return formatCryptoAmount(value, 6);
    return formatCryptoAmount(value, 8);
  }

  function hydrateSnapshotEntry(entry) {
    return {
      ...entry,
      explorerUrl: getExplorerUrl(entry.chain, entry.address)
    };
  }

  function formatObservedAt(value) {
    return formatLocalDateTime(value, { year: undefined, second: undefined });
  }

  async function loadTracker({ silent = false, forceRefresh = false } = {}) {
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    const hasExisting = sections.length > 0;
    if (!hasExisting && !silent) loading = true;
    else refreshing = true;
    if (!hasExisting) error = null;

    try {
      const payload = await fetchTreasurySnapshot({
        forceRefresh,
        signal: controller.signal
      });
      if (destroyed || controller.signal.aborted) return;
      if (!Array.isArray(payload?.sections)) {
        throw new Error('Treasury snapshot returned an invalid payload');
      }

      runePrice = Number(payload.runePrice || 0);
      sections = payload.sections.map((section) => ({
        ...section,
        entries: (section.entries || []).map(hydrateSnapshotEntry)
          .sort((a, b) => b.summary.totalValue - a.summary.totalValue)
      }));
      consolidatedSection = payload.consolidatedSection;
      observedAt = payload.observed_at
        || payload.source_updated_at
        || payload.as_of
        || payload.read_model?.generated_at
        || null;
      snapshotStale = Boolean(payload.stale);
      snapshotPartial = Boolean(payload.partial);
      error = null;
      snapshotWarning = payload.stale
        ? 'Showing the last successful Treasury snapshot while providers recover.'
        : payload.partial
          ? payload.warnings?.length && payload.warnings.every(warning => String(warning).startsWith('Token prices:'))
            ? 'Using cached token prices where available.'
            : 'Some data is from an earlier snapshot.'
          : '';
    } catch (err) {
      if (destroyed || controller.signal.aborted || err?.name === 'AbortError') return;
      console.error('Failed to load Treasury snapshot:', err);
      if (hasExisting) {
        snapshotWarning = 'Refresh unavailable. Showing the last loaded snapshot.';
      } else {
        error = 'Failed to load Treasury Tracker.';
        sections = [];
        consolidatedSection = null;
      }
    } finally {
      if (activeController === controller) {
        loading = false;
        refreshing = false;
        activeController = null;
      }
    }
  }

  $: freshnessState = snapshotStale ? 'STALE' : snapshotPartial ? 'PARTIAL' : 'SNAPSHOT';

  onMount(() => {
    poll = createVisiblePoll(
      () => loadTracker({ silent: sections.length > 0, forceRefresh: sections.length > 0 }),
      { intervalMs: REFRESH_INTERVAL_MS }
    );
  });

  onDestroy(() => {
    destroyed = true;
    poll?.stop();
    activeController?.abort();
  });

  async function chooseScope(key) {
    scope = key;
    accountsOpen = false;
    chooseCategory('');
    await tick();
    dashboard?.scrollIntoView({ block: 'start' });
  }

  function chooseCategory(key) {
    category = key;
    expanded = '';
    search = '';
  }

  function share(value, total) {
    if (value == null || !total) return '—';
    const percent = value * 100 / total;
    return percent > 0 && percent < 0.1 ? '<0.1%' : percent.toFixed(1) + '%';
  }

  $: view = treasuryView(sections, consolidatedSection, runePrice, scope);
  $: positions = filterPositions(view.rows, category, search);
  $: accounts = sections.flatMap(section => section.entries);
  $: errors = view.entries.filter(entry => entry.entryError);
</script>

{#snippet address(entry)}
  {#if entry.explorerUrl}
    <a href={entry.explorerUrl} target="_blank" rel="noreferrer" title={entry.address}
      aria-label={'Open ' + entry.label + ' in explorer'}>{shortenAddress(entry.address, 5, 4)} ↗</a>
  {:else}
    <span title={entry.address}>{shortenAddress(entry.address, 5, 4)}</span>
  {/if}
{/snippet}

<div class="treasury" bind:this={dashboard}>
  <header>
    <h1>Treasury<span>_</span></h1>
    {#if !loading && !error}
      <div class="meta">
        <span class="signal" class:warn={snapshotStale || snapshotPartial}>{freshnessState}</span>
        <span>{observedAt ? formatObservedAt(observedAt) : '—'}</span>
        <span>5m updates</span>
      </div>
    {/if}
    <button class="refresh" disabled={loading || refreshing}
      on:click={() => loadTracker({ forceRefresh: true })}>
      <span>[↻]</span> {refreshing ? 'refreshing' : 'refresh'}
    </button>
  </header>

  {#if loading}
    <p role="status">Loading treasury balances…</p>
  {:else if error}
    <TerminalAlert tone="err">{error}</TerminalAlert>
  {:else}
    <section class="summary" aria-label="Treasury allocation">
      <div class="valuation">
        <div class="caption">{view.scope ? view.name : 'Total treasury value'}</div>
        <div class="total">{formatUsdValue(view.total)}</div>
        {#if view.scope}
          <button class="back" on:click={() => chooseScope('')}>← All addresses</button>
        {:else}
          <div class="split">
            {#each sections as section}
              <button on:click={() => chooseScope(section.key)}>
                <span class="caption">{section.title} <small>{share(section.summary.totalValue, view.total)}</small></span>
                <strong>{formatUsdValue(section.summary.totalValue)}</strong>
              </button>
            {/each}
          </div>
        {/if}
      </div>
      <div class="allocation">
        <div class="ring" aria-hidden="true">
          <svg viewBox="0 0 100 100" fill="none" stroke-width="12">
            <circle cx="50" cy="50" r="43" stroke="var(--term-border)" />
            {#each view.allocations as part}
              {#if part.percent > 0}
                {@const gap = part.percent >= 100 ? 0 : Math.min(0.55, part.percent / 3)}
                <circle cx="50" cy="50" r="43" pathLength="100" stroke={part.color}
                  stroke-dasharray={part.percent - gap + ' 100'} stroke-dashoffset={-part.offset - gap / 2} />
              {/if}
            {/each}
          </svg>
          <div><strong>{view.entries.length}</strong>{view.entries.length === 1 ? 'Address' : 'Addresses'}</div>
        </div>
        <div class="key">
          {#each view.allocations as part}
            <button class:chosen={category === part.key} aria-pressed={category === part.key}
              on:click={() => chooseCategory(category === part.key ? '' : part.key)}>
              <i style:background={part.color}></i>
              <span>{part.label}</span>
              <strong>{formatUsdValue(part.value)}</strong>
              <span>{share(part.value, view.total)}</span>
            </button>
          {/each}
        </div>
      </div>
      {#if snapshotWarning || view.unpriced || errors.length}
        <div class="notice">
          {#if view.unpriced}
            <button aria-pressed={category === 'unpriced'} on:click={() => chooseCategory(category === 'unpriced' ? '' : 'unpriced')}>
              {view.unpriced} unpriced balance{view.unpriced === 1 ? '' : 's'}
            </button> excluded from USD totals.
          {/if}
          {snapshotWarning}
          {#each errors as entry}<div>{entry.label} — {entry.entryError}</div>{/each}
        </div>
      {/if}
    </section>

    <div class="workspace">
      <aside aria-label="Filter by address">
        <div class="panel-head desktop">
          <h2>Addresses</h2>
          <button class="reset" class:chosen={!view.scope} on:click={() => chooseScope('')}>[All {accounts.length}]</button>
        </div>
        <button class="mobile-toggle" aria-expanded={accountsOpen} on:click={() => accountsOpen = !accountsOpen}>
          <span>Addresses</span> <strong>{view.scope ? view.name : 'All ' + accounts.length}</strong> {accountsOpen ? '▴' : '▾'}
        </button>
        <div class="accounts" class:open={accountsOpen}>
          <button class="mobile-all" on:click={() => chooseScope('')}>All {accounts.length} addresses</button>
          {#each sections as section}
            <button class="group" aria-pressed={section.key === view.scope} on:click={() => chooseScope(section.key === view.scope ? '' : section.key)}>
              <span>{section.title} · {section.entries.length}</span>
              <strong>{formatUsdValue(section.summary.totalValue)}</strong>
            </button>
            {#each section.entries as entry}
              {@const selected = accountKey(entry) === view.scope}
              <div class="account" class:selected>
                <button aria-pressed={selected} on:click={() => chooseScope(selected ? '' : accountKey(entry))}>
                  <img src={getChainLogo(entry.chain)} on:error={useCoinFallback} alt={entry.chain} />
                  <span>{entry.label}</span>
                  <strong>{entry.entryError ? '—' : formatUsdValue(entry.summary.totalValue)}</strong>
                </button>
                <div class="link">{@render address(entry)}</div>
              </div>
            {/each}
          {/each}
        </div>
      </aside>

      <section class="positions" bind:clientWidth={positionsWidth} aria-label="Treasury positions">
        <div class="panel-head">
          <h2>Positions <span>{positions.length}</span></h2>
          <input type="search" placeholder="Filter…" aria-label="Filter positions" bind:value={search} />
        </div>
        <div class="tabs" role="group" aria-label="Position type">
          <button aria-pressed={!category} on:click={() => chooseCategory('')}>All</button>
          {#if category !== 'unpriced'}
            {#each view.allocations as part}
              <button aria-pressed={category === part.key} on:click={() => chooseCategory(part.key)}>
                {part.tab} <span>{part.count}</span>
              </button>
            {/each}
          {:else}
            <button aria-pressed="true" on:click={() => chooseCategory('')}>Unpriced ×</button>
          {/if}
        </div>
        <table>
          <thead>
            <tr>
              <th>Position</th>
              <th class="kind">Type</th>
              <th>Amount</th>
              <th>Value USD</th>
              <th class="weight">Share</th>
            </tr>
          </thead>
          <tbody>
            {#each positions as row (row.id)}
              {@const item = row.item}
              {@const isOpen = expanded === row.id}
              <tr class="holding" class:expanded={isOpen} style:--color={row.category.color}>
                <td>
                  <button class="disclose" aria-expanded={isOpen} on:click={() => expanded = isOpen ? '' : row.id}>
                    <span class="arrow">{isOpen ? '▾' : '▸'}</span>
                    <img src={getAssetLogo(item.fullPool || item.asset || 'THOR.RUNE') || '/assets/coins/fallback-logo.svg'} alt="" on:error={useCoinFallback} />
                    <span class="name">{row.name}
                      <small><span class="compact-type">{row.category.type} · </span>{item.nodeStatus || row.chain}</small>
                    </span>
                  </button>
                </td>
                <td class="kind"><i></i>{row.category.type}</td>
                <td class="quantity">
                  {#if item.fullPool}
                    {formatAmount(item.assetAmount)} {item.pool}
                    <small>{formatAmount(item.runeAmount)} RUNE</small>
                  {:else}
                    {formatAmount(item.amount)}{item.nodeAddress ? ' RUNE' : ''}
                  {/if}
                </td>
                <td class="value" class:missing={item.hasMissingPrice || row.value == null}>
                  {item.hasMissingPrice && row.value ? '≥ ' : ''}{formatUsdValue(row.value)}
                  <small>{share(row.value, view.total)}</small>
                </td>
                <td class="weight">
                  {share(row.value, view.total)}
                  {#if row.value && view.total}
                    <div class="track"><span style:width={row.value * 100 / view.total + '%'}></span></div>
                  {/if}
                </td>
              </tr>
              {#if isOpen}
                <tr class="details">
                  <td colspan={positionsWidth <= 590 ? 3 : 5}>
                    <div class="identifier">{item.fullPool || item.asset || item.nodeAddress}</div>
                    {#each row.sources as source}
                      <div class="source">
                        <div>{source.entry.label} {@render address(source.entry)}</div>
                        {#if item.fullPool}
                          <span>{formatAmount(source.item.assetAmount)} {item.pool}</span>
                          <strong>{formatUsdValue(source.item.assetUsdValue)}</strong>
                          <span>{formatAmount(source.item.runeAmount)} RUNE</span>
                          <strong>{formatUsdValue(source.item.runeUsdValue)}</strong>
                        {:else}
                          <span>{formatAmount(source.item.amount)} {item.nodeAddress ? 'RUNE' : row.name}</span>
                          <strong>{formatUsdValue(source.value)}</strong>
                        {/if}
                      </div>
                    {/each}
                  </td>
                </tr>
              {/if}
            {:else}
              <tr><td class="empty" colspan={positionsWidth <= 590 ? 3 : 5}>
                {#if category || search}
                  No matching positions. <button class="reset" on:click={() => chooseCategory('')}>[Clear filters]</button>
                {:else}
                  No positions to display.
                {/if}
              </td></tr>
            {/each}
          </tbody>
        </table>
      </section>
    </div>
  {/if}
</div>

<style>
  .treasury {
    --line: 1px solid var(--term-border);
    --muted: var(--term-text-6);
    --green: var(--term-accent);
    --pad: clamp(12px, 1.5vw, 22px);
    container: treasury / inline-size;
    padding: 20px var(--pad) 48px;
    max-width: 1440px;
    margin: 0 auto;
    color: var(--term-text);
    font: 500 12px/1.45 var(--term-font-mono);
    font-variant-numeric: tabular-nums;
  }
  .treasury :global(*) { font-family: var(--term-font-mono); box-sizing: border-box; }
  button, input {
    font: inherit;
    color: inherit;
    margin: 0;
    border: 0;
    padding: 0;
    border-radius: 0;
    background: transparent;
  }
  button { cursor: pointer; }
  button:disabled { cursor: wait; opacity: .7; }
  button:hover, a:hover, button.chosen, .back, .refresh span, .arrow { color: var(--green); }
  button:focus-visible, input:focus-visible, a:focus-visible { outline: 1px solid var(--green); outline-offset: -1px; }
  a { color: var(--muted); text-decoration: none; }
  header, .meta, .signal, .panel-head, h2, .tabs, .group, .disclose, .mobile-toggle {
    display: flex;
    align-items: center;
  }
  header { gap: 16px; margin-bottom: 16px; }
  h1, h2 { margin: 0; text-transform: uppercase; }
  h1 { font-size: 28px; font-weight: 800; line-height: 1.2; letter-spacing: .06em; margin-right: auto; }
  h1 span { color: var(--green); }
  @media (prefers-reduced-motion: no-preference) {
    h1 span { animation: cursor 1s steps(1) infinite; }
    @keyframes cursor { 50% { opacity: 0; } }
  }
  .meta, .caption, .group, th, .ring, .mobile-toggle, .reset {
    font-size: 11px;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: .08em;
    font-weight: 600;
  }
  .meta { gap: 14px; letter-spacing: .03em; }
  .signal { gap: 7px; color: var(--green); }
  .signal::before { content: ''; width: 6px; height: 6px; background: currentColor; border-radius: 50%; }
  .signal.warn, .missing, .notice { color: var(--term-amber); }
  .refresh, .back { border: var(--line); padding: 8px 12px; }
  .refresh:hover, .back:hover { border-color: var(--green); }
  .summary, aside, .positions { background: var(--term-surface); border: var(--line); min-width: 0; }
  .summary { display: grid; grid-template-columns: 39% 1fr; }
  .valuation { display: flex; flex-direction: column; justify-content: center; padding: 20px 24px; border-right: var(--line); }
  .caption { letter-spacing: .1em; }
  .total { color: var(--green); font-size: 30px; line-height: 1.2; font-weight: 800; margin: 6px 0 22px; }
  .split { display: grid; grid-template-columns: 1fr 1fr; }
  .split button { text-align: left; }
  .split button + button { border-left: var(--line); padding-left: 18px; }
  .split button:hover .caption { color: var(--green); }
  .split strong { display: block; font-size: 15px; margin-top: 3px; }
  .split small { letter-spacing: 0; font-size: 11px; margin-left: 4px; }
  .back { align-self: flex-start; }
  .allocation { display: flex; align-items: center; gap: 2.6cqw; padding: 14px 2.3cqw; }
  .ring { width: clamp(126px,14cqw,164px); position: relative; flex-shrink: 0; text-align: center; }
  .ring svg { display: block; width: 100%; transform: rotate(-90deg); }
  .ring div { position: absolute; inset: 0; display: grid; align-content: center; letter-spacing: .04em; }
  .ring strong { color: var(--term-text); font-size: 23px; line-height: 1.25; }
  .key { flex: 1; }
  .key button {
    width: 100%; display: grid; grid-template-columns: auto 1fr auto 52px;
    align-items: center; gap: 12px; text-align: left; padding: 9px 0;
    border-bottom: var(--line);
  }
  .key button:last-child { border: 0; }
  .key button span:last-child { text-align: right; color: var(--muted); }
  .key strong { font-size: 13px; }
  i { display: inline-block; background: var(--color); width: 8px; height: 8px; }
  .notice {
    grid-column: 1 / -1;
    background: var(--term-amber-soft);
    border-top: 1px solid var(--term-amber-edge);
    padding: 8px var(--pad);
    font-size: 11px;
  }
  .notice button { color: inherit; border-bottom: 1px dashed; }
  .notice button:hover { border-bottom-style: solid; }
  .workspace {
    display: grid;
    grid-template-columns: clamp(300px, 31%, 390px) minmax(0, 1fr);
    align-items: start;
    margin-top: 16px;
    gap: 16px;
  }
  .positions { container: positions / inline-size; }
  .panel-head { padding: 8px 16px; min-height: 52px; justify-content: space-between; gap: 8px; border-bottom: var(--line); }
  h2, .mobile-toggle { color: white; font-weight: 700; letter-spacing: .08em; font-size: 13px; gap: 10px; }
  h2::before, .mobile-toggle::before { content: ''; background: var(--green); width: 5px; height: 13px; }
  h2 span { color: var(--muted); font-size: 11px; }
  .reset { padding: 7px 0; }
  .group {
    width: 100%; justify-content: space-between; padding: 10px 14px;
    background: var(--term-surface-deep); border-bottom: var(--line);
  }
  .group[aria-pressed=true], .group:hover, .selected button { color: var(--green); }
  .group strong { letter-spacing: 0; font-size: 12px; }
  .account { position: relative; border-bottom: var(--line); }
  .account:last-child { border: 0; }
  .account button {
    display: grid; grid-template-columns: 24px minmax(0,1fr) auto;
    gap: 10px; width: 100%; text-align: left; align-items: start;
    padding: 12px 14px 29px;
  }
  .account button span { font-weight: 600; overflow-wrap: anywhere; grid-column: 2; }
  .account button img { position: absolute; top: calc(50% - 11px); }
  .account button strong { align-self: center; }
  .link { position: absolute; bottom: 8px; left: 48px; font-size: 11px; }
  .link a { padding: 4px 0; }
  .account:hover, .holding:hover, .source:hover { background: var(--term-surface-hover); }
  .account.selected, .expanded { background: var(--term-accent-soft); }
  .account.selected { border-left: 2px solid var(--green); }
  .mobile-toggle, .mobile-all { display: none; }
  input { min-width: 0; width: min(48%,220px); padding: 7px 10px; background: var(--term-surface-deep); border: var(--line); }
  input::placeholder { color: var(--term-text-7); }
  .tabs { padding: 0 12px; gap: 4px; flex-wrap: wrap; border-bottom: var(--line); }
  .tabs button { font-size: 12px; font-weight: 600; padding: 12px; border-bottom: 2px solid transparent; }
  .tabs span { font-size: 11px; color: var(--muted); margin-left: 3px; }
  .tabs button[aria-pressed=true] { color: var(--green); border-color: var(--green); }
  table { width: 100%; border-collapse: separate; border-spacing: 0; table-layout: fixed; }
  th, td { text-align: right; border-bottom: var(--line); padding: 9px 12px; }
  th { position: sticky; top: 0; background: var(--term-surface-deep); z-index: 2; }
  th:first-child, td:first-child, .kind { text-align: left; }
  th:first-child { width: 28%; padding-left: 16px; }
  th.kind { width: 15%; }
  th:nth-child(3) { width: 26%; }
  th.weight { width: 12%; }
  td { overflow-wrap: anywhere; }
  tr:last-child td { border-bottom: 0; }
  .holding { position: relative; }
  .holding td:first-child { padding: 0; }
  .disclose { gap: 10px; padding: 10px 0 10px 14px; text-align: left; }
  .disclose::after { content: ''; position: absolute; inset: 0; }
  .disclose:focus-visible::after { outline: 1px solid var(--green); outline-offset: -1px; }
  img { width: 23px; height: 23px; object-fit: contain; flex-shrink: 0; }
  .name { font-size: 13px; font-weight: 700; min-width: 0; }
  .name small, .quantity small, .value small { display: block; font-weight: 500; font-size: 11px; color: var(--muted); }
  td.kind { font-size: 11px; white-space: nowrap; }
  .kind i { width: 6px; height: 6px; margin-right: 7px; vertical-align: 1px; }
  .value { font-weight: 700; }
  .value small, .compact-type { display: none; }
  .weight { font-size: 11px; color: var(--muted); }
  .track { background: var(--term-border); height: 3px; margin-top: 5px; }
  .track span { display: block; height: 100%; background: var(--color); }
  .details td, .empty { padding: 12px 18px; text-align: left; background: var(--term-surface-deep); }
  .identifier { color: var(--muted); font-size: 11px; }
  .source { display: grid; grid-template-columns: 1fr auto auto; gap: 4px 14px; padding-top: 10px; align-items: center; }
  .source div { grid-row: 1 / 3; }
  .source span { overflow-wrap: anywhere; }
  .source a { display: block; font-size: 11px; }
  .source span, .source strong { text-align: right; }
  .source span { grid-column: 2; }
  .empty { text-align: center; }
  @container positions (max-width: 690px) {
    td, th { padding: 9px 7px; }
    .tabs button { padding: 12px 8px; }
    .disclose { gap: 7px; padding-left: 9px; }
    .name { font-size: 12px; }
    .quantity { font-size: 11px; }
  }
  @container positions (max-width: 590px) {
    .kind, .weight { display: none; }
    .name .compact-type { display: inline; color: var(--color); }
    .value small { display: block; }
    th:first-child { width: 39%; }
    th:nth-child(3) { width: 34%; }
    .source { grid-template-columns: 1fr auto; gap: 5px; }
    .source div { grid-column: 1 / -1; grid-row: auto; }
    .source a { display: inline; }
    .source span { grid-column: 1; text-align: left; }
  }
  @container positions (max-width: 440px) {
    .tabs { gap: 0; padding: 0 5px; justify-content: space-between; }
    .tabs button { padding: 12px 6px; font-size: 11px; }
    .tabs span { display: none; }

    .panel-head { padding: 7px 10px; }
    .quantity, .value { padding: 6px 5px; font-size: 11px; }
    .value { white-space: nowrap; }
    .disclose { gap: 5px; padding-left: 5px; }
    img { width: 18px; height: 18px; }
    .name small { font-size: 11px; }
    th { padding: 8px 5px; letter-spacing: .02em; }
    .arrow { font-size: 10px; }
  }
  @container treasury (max-width: 960px) {
    .workspace { grid-template-columns: 1fr; gap: 10px; }
    .desktop, .accounts { display: none; }
    .accounts.open, .mobile-all { display: block; }
    .mobile-all { color: var(--green); padding: 10px 14px; width: 100%; text-align: left; }
    .mobile-toggle { display: flex; width: 100%; padding: 12px; font-size: 11px; text-align: left; }
    .mobile-toggle strong { margin-left: auto; font-size: 11px; color: var(--green); letter-spacing: 0; }
    .valuation { padding: 16px; }
    .split button + button { padding-left: 10px; }
    .key button { gap: 8px; }
  }
  @container treasury (max-width: 780px) {
    .summary { grid-template-columns: 1fr; }
    .valuation { display: grid; grid-template-columns: 1fr 1.5fr; border-right: 0; border-bottom: var(--line); align-items: center; }
    .split, .back { grid-row: 1 / 3; grid-column: 2; }
    .back { justify-self: end; align-self: center; }
    .total { margin: 5px 0 0; font-size: 24px; }
    .allocation { gap: 5cqw; padding: 10px 5cqw; }
    .ring { width: 120px; }
    .key button { padding: 7px 0; }
    .meta span:last-child { display: none; }
  }
  @container treasury (max-width: 560px) {
    header { flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
    h1 { font-size: 22px; }
    .meta { order: 1; width: 100%; justify-content: space-between; gap: 5px; font-size: 11px; }
    .meta span:last-child { display: inline; }
    .summary { grid-template-columns: minmax(0,1fr) clamp(82px, 28cqw, 120px); }
    .allocation { display: contents; }
    .ring { grid-area: 1 / 2; width: 100%; padding: 0 9px 0 0; align-self: center; }
    .ring div { right: 9px; font-size: 0; }
    .ring strong { display: none; }
    .ring div::after { content: 'USD'; font-size: 11px; letter-spacing: .06em; }
    .valuation { display: block; padding: 12px 6px 12px 12px; border: 0; }
    .split small { display: none; }
    .total { margin: 3px 0 12px; }
    .split strong { font-size: 13px; }
    .key { display: grid; grid-column: 1 / -1; grid-template-columns: 1fr 1fr; border-top: var(--line); }
    .key button { grid-template-columns: auto 1fr auto; padding: 8px 11px; font-size: 11px; gap: 3px 6px; text-align: left; }
    .key button:nth-child(odd) { border-right: var(--line); }
    .key button:nth-child(3) { border-bottom: 0; }
    .key button span:first-of-type { grid-column: 2 / -1; }
    .key strong { grid-column: 1 / 3; }
    .key strong { font-size: 11px; }
    .workspace { margin-top: 10px; }
    .notice { padding: 7px 10px; }
  }
  @container treasury (max-width: 370px) {
    .meta span:last-child { display: none; }
    .key button { padding: 7px 9px; }
    .total { font-size: 22px; }
    .split strong { font-size: 12px; }
    .split button + button { padding-left: 6px; }
    .name { font-size: 11px; }
  }
  @container positions (max-width: 345px) {
    th:first-child { width: 36%; }
    th:nth-child(3) { width: 35%; }
    .disclose img { display: none; }
  }
  @media (max-width: 600px) {
    .treasury { padding: 12px 8px 32px; }
  }
</style>
