<script>
  import { onDestroy } from 'svelte';
  import { fetchFinancialChainFlows } from './api.js';
  import { foldSmallChains, OTHER_CHAIN } from '../../../shared/financials/chain-flows.js';
  import { chainFlowMatrix, chainFlowSummary, layoutChainFlow } from './chain-flow.js';
  import { formatFinancialAmount } from '../../../shared/financials/model.js';
  import { formatLocalDateTime } from '../utils/datetime.js';

  export let day;
  export let timeZone;
  /** Changes whenever the parent reloads the day, so an open day stays current. */
  export let refreshKey = 0;

  const OUT_COLOR = '#78b0ff';
  const IN_COLOR = '#f2be36';
  const REST_COLOR = '#8c8c8c';

  let raw = null, error = '', loading = true, request, sequence = 0, destroyed = false;
  let selected = '', hovered = null, showTable = false, width = 0;

  async function load(silent) {
    const id = ++sequence;
    if (!silent) loading = true;
    request?.abort();
    request = new AbortController();
    try {
      const result = await fetchFinancialChainFlows(day, { signal: request.signal, timeZone });
      if (destroyed || id !== sequence) return;
      raw = result;
      error = '';
    } catch (failure) {
      if (!destroyed && id === sequence && failure.name !== 'AbortError') error = failure.message;
    } finally {
      if (!destroyed && id === sequence) loading = false;
    }
  }

  let loadedFor = '';
  // A function call keeps `raw` out of the reactive dependencies, so a
  // finished load cannot trigger the next one.
  function sync(target, _refreshKey) {
    const fresh = target !== loadedFor;
    loadedFor = target;
    load(!fresh && raw !== null);
  }
  $: sync(`${day}|${timeZone}`, refreshKey);
  onDestroy(() => { destroyed = true; sequence++; request?.abort(); });

  const label = (chain) => (chain === OTHER_CHAIN ? 'Other' : chain);

  $: tracked = raw?.availability === 'tracked';
  $: data = tracked ? foldSmallChains(raw, { minShare: 0.01, maxChains: 10 }) : null;
  $: unit = data && data.totalUsd !== null ? 'usd' : 'rune';
  $: amount = (flow) => formatFinancialAmount(flow ? (unit === 'usd' ? flow.usd : flow.rune) : 0, unit);
  $: plain = (value) => formatFinancialAmount(value, unit);
  $: chains = data?.chains || [];
  $: if (chains.length && !chains.some((chain) => chain.chain === selected)) selected = chains[0].chain;
  $: narrow = width > 0 && width < 560;
  $: chartWidth = Math.max(320, width || 680);
  $: chartHeight = Math.max(260, chains.length * (narrow ? 34 : 40));
  $: layout = data ? layoutChainFlow(data, { width: chartWidth, height: chartHeight, labelWidth: narrow ? 58 : 150, gap: 13 }) : null;
  $: ordered = layout
    ? [...layout.ribbons].sort((a, b) => Number(a.from === selected || a.to === selected) - Number(b.from === selected || b.to === selected))
    : [];
  $: summary = data ? chainFlowSummary(data, selected) : null;
  $: matrix = data && showTable ? chainFlowMatrix(data) : null;
  $: reverse = hovered ? data.flows.find((flow) => flow.from === hovered.to && flow.to === hovered.from) : null;
  $: nodeValue = (chain, side) => {
    const row = chains.find((item) => item.chain === chain);
    if (!row) return '';
    return plain(unit === 'usd' ? (side === 'out' ? row.outUsd : row.inUsd) : (side === 'out' ? row.outRune : row.inRune));
  };

  function ribbonColor(ribbon) {
    if (ribbon.from === selected) return OUT_COLOR;
    if (ribbon.to === selected) return IN_COLOR;
    return REST_COLOR;
  }
  const touches = (ribbon, chain) => ribbon.from === chain || ribbon.to === chain;
</script>

<section class="chain-flow" aria-labelledby="chain-flow-title" aria-busy={loading}>
  <h4 id="chain-flow-title">SWAP VOLUME BETWEEN CHAINS
    <span>{data ? `${plain(unit === 'usd' ? data.totalUsd : data.totalRune)} · ${data.swaps.toLocaleString('en-US')} SWAPS` : ''}</span>
  </h4>

  {#if error}
    <p class="note warn">{error} <button type="button" on:click={() => load(false)}>[R] retry</button></p>
  {:else if loading && !raw}
    <p class="note">Loading chain flows…</p>
  {:else if raw?.availability === 'before-tracking'}
    <p class="note">Chain flows come from the saved swap ledger, which {raw.trackingSince ? `began ${formatLocalDateTime(raw.trackingSince)}` : 'has not started'}. Earlier days are not available.</p>
  {:else if !tracked}
    <p class="note">Chain flows are not available from this backend yet.</p>
  {:else if !chains.length}
    <p class="note">No swaps recorded in this window yet.</p>
  {:else}
    <p class="note">
      Each chain appears twice: on the left as the chain swaps came <strong>from</strong>, on the right as the chain they went <strong>to</strong>.
      A ribbon's thickness is its volume, so BTC → ETH and ETH → BTC are two separate ribbons. Pick a chain to colour its flows.
    </p>

    <div class="chips" role="group" aria-label="Highlight a chain">
      {#each chains as chain (chain.chain)}
        <button type="button" class:active={chain.chain === selected} aria-pressed={chain.chain === selected}
          on:click={() => { selected = chain.chain; }}>{label(chain.chain)}</button>
      {/each}
    </div>

    <div class="legend" aria-hidden="true">
      <span><i style="background: {OUT_COLOR}"></i>Leaving {label(selected)}</span>
      <span><i style="background: {IN_COLOR}"></i>Arriving on {label(selected)}</span>
      <span><i style="background: {REST_COLOR}; opacity: 0.5"></i>Other flows</span>
    </div>

    <div class="plot" bind:clientWidth={width}>
      {#if layout}
        <svg viewBox="0 0 {layout.width} {layout.height + 18}" width="100%" role="img"
          aria-label="Swap volume between chains. Sources on the left, destinations on the right. Use the table view for exact values.">
          {#each ordered as ribbon (`${ribbon.from}>${ribbon.to}`)}
            <!-- svelte-ignore a11y_no_static_element_interactions (Pointer hover only adds detail; every value is in the table view.) -->
            <path d={ribbon.path} fill="none" stroke={ribbonColor(ribbon)}
              stroke-width={Math.max(1, ribbon.thickness - 1)}
              stroke-opacity={hovered === ribbon ? 0.95 : touches(ribbon, selected) ? 0.62 : 0.14}
              on:mouseenter={() => { hovered = ribbon; }} on:mouseleave={() => { hovered = null; }}>
              <title>{label(ribbon.from)} → {label(ribbon.to)}: {amount(ribbon)}</title>
            </path>
          {/each}
          {#each layout.left as node (node.chain)}
            <rect x={node.x} y={node.y} width={node.width} height={Math.max(1.5, node.height)}
              fill={node.chain === selected ? OUT_COLOR : REST_COLOR} />
            <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions (The chain buttons above do the same by keyboard.) -->
            <text x={node.x - 8} y={node.y + node.height / 2 + 4} text-anchor="end" class:on={node.chain === selected}
              on:click={() => { selected = node.chain; }}>{label(node.chain)} <tspan class="val">{nodeValue(node.chain, 'out')}</tspan></text>
          {/each}
          {#each layout.right as node (node.chain)}
            <rect x={node.x} y={node.y} width={node.width} height={Math.max(1.5, node.height)}
              fill={node.chain === selected ? IN_COLOR : REST_COLOR} />
            <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions (The chain buttons above do the same by keyboard.) -->
            <text x={node.x + node.width + 8} y={node.y + node.height / 2 + 4} class:on={node.chain === selected}
              on:click={() => { selected = node.chain; }}>{label(node.chain)} <tspan class="val">{nodeValue(node.chain, 'in')}</tspan></text>
          {/each}
          <text class="axis" x="0" y={layout.height + 14}>FROM CHAIN</text>
          <text class="axis" x={layout.width} y={layout.height + 14} text-anchor="end">TO CHAIN</text>
        </svg>
      {/if}
    </div>

    <p class="readout" role="status">
      {#if hovered}
        {label(hovered.from)} → {label(hovered.to)}: <strong>{amount(hovered)}</strong> in {hovered.swaps.toLocaleString('en-US')} swaps
        {#if hovered.from === hovered.to}· swaps that stayed on {label(hovered.from)}
        {:else}· the reverse, {label(hovered.to)} → {label(hovered.from)}: <strong>{amount(reverse)}</strong>{/if}
      {:else if summary}
        {label(summary.chain)}: <strong>{plain(summary.sent)}</strong> left, <strong>{plain(summary.received)}</strong> arrived,
        net <strong>{plain(Math.abs(summary.net))}</strong> {summary.net < 0 ? 'outflow' : 'inflow'}.
      {/if}
    </p>

    <button type="button" class="toggle" aria-expanded={showTable} on:click={() => { showTable = !showTable; }}>
      {showTable ? '[−] hide table' : '[+] show as table'}
    </button>
    {#if matrix}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users need to scroll the table.) -->
      <div class="table-scroll" tabindex="0" role="region" aria-label="Swap volume from each chain to each chain">
        <table>
          <thead><tr><th scope="col">FROM ↓ · TO →</th>{#each matrix.chains as chain}<th scope="col" class="amount">{label(chain)}</th>{/each}</tr></thead>
          <tbody>
            {#each matrix.rows as row (row.from)}
              <tr><th scope="row">{label(row.from)}</th>{#each row.cells as cell}<td class="amount" class:empty={!cell}>{cell ? amount(cell) : '—'}</td>{/each}</tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}

    <p class="note">
      Swaps started in this window, grouped by the chain of the asset sold and the asset bought. Trade-account and secured assets count as
      their underlying chain; RUNE and other native assets are THOR. This is economic flow: a trade-account swap moves nothing on the
      underlying chains when it executes. Volume is the executed input side{unit === 'usd' ? `, in USD at the window's average RUNE price (${formatFinancialAmount(data.runePriceUsd, 'usd', false)})` : ', in RUNE'}.
      {#if data.folded.length}Other = {data.folded.join(', ')}.{/if}
      {#if data.unattributed.swaps}{data.unattributed.swaps.toLocaleString('en-US')} swaps with no recorded output yet are left out.{/if}
      {#if raw.partial}Day in progress.{/if}
      {#if !raw.partial && raw.final === false}Still settling: streaming swaps that started this day may add volume for up to a day after it closes.{/if}
    </p>
  {/if}
</section>

<style>
  .chain-flow { margin: 16px 0 8px; }
  h4 { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; font: 12px var(--term-font-mono); color: var(--term-text); margin: 16px 0 10px; }
  h4 span { font-size: 11px; color: var(--term-text-3); }
  .note, .readout { font: 11px/1.7 var(--term-font-mono); color: var(--term-text-3); margin: 8px 0; max-width: 110ch; }
  .note strong, .readout strong { color: var(--term-text); font-weight: 600; }
  .readout { font-size: 12px; color: var(--term-text-2); min-height: 20px; }
  .warn { color: var(--term-amber); }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0; }
  button { color: var(--term-text-2); font: 11px var(--term-font-mono); border: 1px solid var(--term-border); border-radius: 0; background: transparent; padding: 6px 9px; cursor: pointer; }
  button:hover { color: var(--term-accent); }
  button:focus-visible, .table-scroll:focus-visible { outline: 2px solid var(--term-accent); outline-offset: 2px; }
  .chips button.active { color: var(--term-text); border-color: var(--term-accent); background: var(--term-accent-soft); }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 16px; font: 11px var(--term-font-mono); color: var(--term-text-2); margin-bottom: 8px; }
  .legend span { display: inline-flex; align-items: center; gap: 6px; }
  .legend i { width: 10px; height: 10px; display: inline-block; }
  .plot { width: 100%; min-width: 0; }
  svg { display: block; }
  path { cursor: pointer; }
  text { font: 12px var(--term-font-mono); fill: var(--term-text-3); cursor: pointer; }
  text.on { fill: var(--term-text); font-weight: 600; }
  text .val { fill: var(--term-text-3); font-weight: 400; }
  text.on .val { fill: var(--term-text-2); }
  text.axis { font-size: 11px; letter-spacing: 0.08em; cursor: default; }
  .toggle { margin: 4px 0 8px; }
  .table-scroll { overflow: auto; }
  table { border-collapse: collapse; width: 100%; font: 12px var(--term-font-mono); white-space: nowrap; }
  th, td { padding: 8px; text-align: left; border-bottom: 1px solid var(--term-border); font-weight: 400; }
  thead th { font-size: 11px; color: var(--term-text-3); }
  tbody th { color: var(--term-text); }
  .amount { text-align: right; }
  td.amount { color: var(--term-text-2); }
  td.empty { color: var(--term-text-3); }
  @media (max-width: 560px) { text .val { display: none; } }
</style>
