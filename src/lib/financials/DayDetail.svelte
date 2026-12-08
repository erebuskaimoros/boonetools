<script>
  import { onMount, onDestroy } from 'svelte';
  import { fetchFinancialDay, fetchFinancialPeriod } from './api.js';
  import ChainFlow from './ChainFlow.svelte';
  import { fetchPoolAnalysisSwaps } from '../pool-analysis/api.js';
  import { subscribeLiveStream } from '../api/chain-stream.js';
  import {
    FINANCIAL_DAY_SSE_DEBOUNCE_MS,
    financialDayLiveRefreshDelay,
    financialDayPollDelay,
    shouldRefreshFinancialDayOnModelReady
  } from './day-poll.js';
  import { financialDayStatus } from './day-status.js';
  import { formatFinancialAmount } from '../../../shared/financials/model.js';
  import { formatLocalDateTime, formatLocalHour, localTimeZone } from '../utils/datetime.js';
  export let day = '';
  export let period = 'day';
  export let start = '';
  export let endDay = '';
  export let poolAsset = '';
  export let timeZone = localTimeZone();
  export let onClose = () => {};
  let detail = null, error = '', loading = true, request, timer, sseTimer, streamHandle, destroyed = false, sequence = 0;
  let lastLoadedAt = NaN, lastRevision = null, pendingSseRefresh = false;
  let showMethod = false;
  $: effectivePeriod = poolAsset ? 'day' : (period || 'day');
  $: effectiveStart = start || day;
  $: resolvedEndDay = detail?.endDay || endDay;
  $: displayZone = effectivePeriod === 'week' || effectivePeriod === 'month' ? 'UTC' : timeZone;
  $: dayStatus = financialDayStatus(detail, { timeZone: displayZone });
  $: periodHeading = effectivePeriod === 'hour'
    ? formatLocalHour(effectiveStart, { year: 'numeric', timeZone })
    : effectivePeriod === 'week'
      ? `WEEK ${effectiveStart}${resolvedEndDay ? ` → ${resolvedEndDay}` : ''}`
      : effectivePeriod === 'month'
        ? `MONTH ${effectiveStart}`
        : effectiveStart;
  $: periodKindLabel = effectivePeriod === 'hour'
    ? 'UTC hour'
    : effectivePeriod === 'week'
      ? 'UTC week'
      : effectivePeriod === 'month'
        ? 'UTC month'
        : 'Local day';
  $: periodPlural = effectivePeriod === 'day' ? 'days' : `${effectivePeriod}s`;
  const usd = value => formatFinancialAmount(value, 'usd', false);
  const assetLabel = value => String(value || '—').split('-')[0];
  $: time = value => formatLocalDateTime(value, { year: undefined, timeZone: displayZone });
  const bps = value => Number.isFinite(value) ? `${(value * 10000).toFixed(2)} bps` : '—';
  function scheduleLiveRefresh(revision = null) {
    if (destroyed || !shouldRefreshFinancialDayOnModelReady(detail)) return;
    if (revision && revision === lastRevision) return;
    if (revision) lastRevision = revision;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      pendingSseRefresh = true;
      return;
    }
    if (sseTimer) return;
    const baseDelay = financialDayLiveRefreshDelay(lastLoadedAt, Date.now(), FINANCIAL_DAY_SSE_DEBOUNCE_MS);
    const jitter = 150 + Math.floor(Math.random() * 351);
    sseTimer = setTimeout(() => {
      sseTimer = null;
      if (!destroyed && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
        load(true);
      }
    }, baseDelay + jitter);
  }
  async function load(silent = false) {
    const id = ++sequence;
    clearTimeout(timer);
    clearTimeout(sseTimer);
    sseTimer = null;
    if (!silent && !detail) loading = true;
    request?.abort(); request = new AbortController();
    try {
      const result = await (poolAsset
        ? fetchPoolAnalysisSwaps(poolAsset, effectiveStart, { signal: request.signal, timeZone })
        : effectivePeriod === 'day'
          ? fetchFinancialDay(effectiveStart, { signal: request.signal, timeZone })
          : fetchFinancialPeriod(effectivePeriod, effectiveStart, { signal: request.signal, timeZone }));
      if (destroyed || id !== sequence) return;
      detail = result; error = '';
      lastLoadedAt = Date.now();
    } catch (failure) { if (!destroyed && id === sequence && failure.name !== 'AbortError') error = failure.message; }
    finally {
      if (!destroyed && id === sequence) {
        loading = false;
        const nextPoll = financialDayPollDelay(detail, error);
        if (nextPoll !== null) timer = setTimeout(refreshWhenVisible, nextPoll);
      }
    }
  }
  function refreshWhenVisible() {
    if (destroyed) return;
    if (document.visibilityState === 'visible') load(true);
    else timer = setTimeout(refreshWhenVisible, 5000);
  }
  onMount(() => {
    streamHandle = subscribeLiveStream({
      models: ['financials:all:v1'],
      onModelReady: (event) => scheduleLiveRefresh(event?.revision || null),
      onReset: () => scheduleLiveRefresh(null)
    });
    const onVisible = () => {
      if (document.visibilityState === 'visible' && pendingSseRefresh) {
        pendingSseRefresh = false;
        scheduleLiveRefresh(null);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    load();
    return () => document.removeEventListener('visibilitychange', onVisible);
  });
  onDestroy(() => {
    destroyed = true;
    sequence++;
    streamHandle?.close();
    request?.abort();
    clearTimeout(timer);
    clearTimeout(sseTimer);
  });
</script>

<section class="day-detail" aria-label={`Top swaps by fees ${poolAsset ? `for ${poolAsset}` : 'and pools'} for ${periodHeading} in ${displayZone}`} aria-busy={loading || detail?.loading}>
  <header><h3><span aria-hidden="true">▌</span> {poolAsset ? `${assetLabel(poolAsset)} · ` : ''}{periodHeading} <span class="muted">· {displayZone}{detail?.partial ? ' · IN PROGRESS' : ''}</span></h3>
    <button on:click={onClose} aria-label={`Close ${effectivePeriod} details`}>[×] close</button></header>
  {#if detail?.windowFrom && detail?.windowTo}<p class="basis">{periodKindLabel} · {time(detail.windowFrom)} → {time(detail.windowTo)}</p>{/if}
  <p class="progress" role="status">
    {#if !error && detail?.deferred}
      {dayStatus.pauseLabel}{detail.retryAt ? ` until ${formatLocalDateTime(detail.retryAt, { timeZone: displayZone })}` : ''} · saved progress is preserved.
      <span class="deferred-reason">{detail.error}</span>
    {:else if error || detail?.error}{error || detail.error} <button on:click={() => load(false)}>[R] retry</button>
    {:else if loading || detail?.loading}Loading {poolAsset ? 'saved pool swaps' : detail?.poolRanking ? 'swap rankings' : `the ${effectivePeriod}’s rankings`}{detail?.progress?.pages ? ` · ${detail.progress.pages} swap pages checked` : ''}…
    {:else if detail?.availability === 'before-tracking'}Pool swap tracking {detail.trackingSince ? `began ${formatLocalDateTime(detail.trackingSince, { timeZone: displayZone })}` : 'has not started'}. Earlier days are not backfilled.
    {:else if poolAsset && !detail?.through}Waiting for the first captured blocks…
    {:else if poolAsset}Through {detail?.through ? formatLocalDateTime(detail.through, { timeZone: displayZone }) : `${effectiveStart} UTC`}{detail?.refreshing ? ' · refreshing' : ''}
    {:else if detail?.refreshing}Refreshing swap rankings…{/if}
  </p>
  {#if poolAsset && detail?.availability === 'tracked'}
    {#if detail.partialCoverage}<p class="warning">PARTIAL FIRST DAY · Tracking began {formatLocalDateTime(detail.coverageFrom, { timeZone: displayZone })}. Swaps started earlier are excluded.</p>{/if}
    {#if !detail.coverageComplete}<p class="warning">Incomplete block coverage{detail.missingBlocks ? ` · ${detail.missingBlocks} missing blocks` : ''}{detail.unattributedBlocks ? ` · ${detail.unattributedBlocks} blocks with unavailable pool attribution` : ''}{detail.stale ? ' · block feed delayed' : ''}. Rankings cover saved observations only.</p>{/if}
  {/if}
  {#if !poolAsset && detail?.partialCoverage && detail?.coverageFrom}
    <p class="warning">PARTIAL COVERAGE · Swap tracking began {formatLocalDateTime(detail.coverageFrom, { timeZone: displayZone })}. Swaps started earlier in this {effectivePeriod} are excluded; pool volume covers the full {effectivePeriod}.</p>
  {/if}
  {#if dayStatus.warning}<p class="warning">{dayStatus.warning}</p>{/if}
  {#if dayStatus.settlement}<p class="basis">{dayStatus.settlement}</p>{/if}
  {#if !poolAsset}<ChainFlow period={effectivePeriod} start={effectiveStart} day={effectiveStart} {timeZone} refreshKey={lastLoadedAt} />{/if}
  <div class="rankings" class:pool-only={poolAsset}>
    <section aria-labelledby="top-swaps-title"><h4 id="top-swaps-title">TOP 10 SWAPS BY FEES <span>{poolAsset ? 'THIS POOL’S FEES' : 'LIQUIDITY FEES'} · USD</span></h4>
      {#if !poolAsset && dayStatus.swapThrough}<p class="basis">{dayStatus.swapThrough}</p>{/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users need to scroll the table.) -->
      <div class="table-scroll" tabindex="0" role="region" aria-label="Top ten swaps by liquidity fees paid">
        <table><thead><tr><th scope="col">#</th><th scope="col">SWAP</th><th scope="col" class="amount">VALUE</th><th scope="col" class="amount">{poolAsset ? 'POOL FEES' : 'FEES'}</th><th scope="col" class="amount">RATE</th></tr></thead>
          <tbody>{#each detail?.swaps || [] as row, index (row.txId)}<tr><td>{String(index + 1).padStart(2, '0')}</td>
            <th scope="row" title={`${row.inputAsset} → ${row.outputAsset}`}><a href={`https://thorchain.net/tx/${encodeURIComponent(row.txId)}`} target="_blank" rel="noreferrer" title={`${row.txId} · ${time(row.timestamp)}`}>{assetLabel(row.inputAsset)} <span class="muted">→</span> {assetLabel(row.outputAsset)}</a>{#if row.streaming}<small>STREAMING</small>{/if}</th>
            <td class="amount value">{usd(row.volumeUsd)}</td><td class="amount">{usd(row.feeUsd)}</td><td class="amount value">{bps(row.feeRate)}</td>
          </tr>{/each}
          {#if !detail?.swaps?.length}<tr><td colspan="5" class="empty">{loading || detail?.loading ? 'Loading saved rankings…' : error || detail?.error ? 'Swap ranking unavailable.' : detail?.availability === 'before-tracking' ? 'Not tracked for this day.' : detail?.swapAvailability === 'before-tracking' ? `Swap tracking ${detail.trackingSince ? `began ${formatLocalDateTime(detail.trackingSince, { timeZone: displayZone })}` : 'has not started'}. Earlier ${periodPlural} show complete pool volume only.` : detail?.pendingSwaps ? 'Waiting for saved swap candidates to finish verification…' : 'No completed, priced swaps in the captured window.'}</td></tr>{/if}</tbody>
        </table>
      </div>
    </section>
    {#if !poolAsset}<section aria-labelledby="top-pools-title"><h4 id="top-pools-title">TOP 10 POOLS <span>EXECUTED VOLUME · USD</span></h4>
      {#if dayStatus.poolThrough || dayStatus.swapThrough}<p class="basis">{dayStatus.poolThrough || dayStatus.swapThrough}</p>{/if}
      {#if dayStatus.poolWarning}<p class="warning">{dayStatus.poolWarning}</p>{/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users need to scroll the table.) -->
      <div class="table-scroll" tabindex="0" role="region" aria-label="Top ten pools by volume">
        <table><thead><tr><th scope="col">#</th><th scope="col">POOL</th><th scope="col" class="amount">VOLUME</th></tr></thead>
          <tbody>{#each detail?.pools || [] as row, index (row.asset)}<tr><td>{String(index + 1).padStart(2, '0')}</td><th scope="row" title={row.asset}>{assetLabel(row.asset)}</th><td class="amount">{usd(row.volumeUsd)}</td></tr>{/each}
          {#if !detail?.pools?.length}<tr><td colspan="3" class="empty">{dayStatus.poolEmpty || (loading || detail?.loading ? 'Waiting for complete pool coverage…' : error || detail?.error ? 'Pool ranking unavailable.' : 'No pool volume in this window.')}</td></tr>{/if}</tbody>
        </table>
      </div>
    </section>{/if}
  </div>
  <button class="method-toggle" aria-expanded={showMethod} on:click={() => showMethod = !showMethod}>{showMethod ? '[−] method' : '[?] method'}</button>
  {#if showMethod}
  {#if poolAsset}
  <p class="basis">Ranked by liquidity fees earned by {assetLabel(poolAsset)}, in USD, for swaps started on the selected local day. Includes this pool’s executed legs across the entire stream. Value is the whole route’s input; rate is this pool’s fees ÷ input value. USD uses the saved RUNE price at the swap’s start.</p>
  <p class="basis">Tracking runs in the background from launch onward. Saved swaps remain available after the day closes; unfinished candidates are checked by transaction ID. Earlier days are not backfilled.</p>
  {:else if effectivePeriod === 'hour'}
  <p class="basis">Swaps rank by THORChain liquidity fees paid, in USD, for swaps started during this UTC clock hour (displayed in your local timezone). Value is the input amount once per route; rate is fees ÷ input value. Pool volume counts each executed leg within the same hour; cross-asset swaps touch two pools.</p>
  <p class="basis">Hourly top swaps and chain flows read directly from the finalized-block swap ledger. Pool rankings use exact 15-minute Pool Analysis prefixes plus live finalized blocks for an open hour.</p>
  {:else if effectivePeriod === 'week' || effectivePeriod === 'month'}
  <p class="basis">Swaps rank by THORChain liquidity fees paid, in USD, for swaps started during this UTC {effectivePeriod === 'week' ? 'calendar week (Mon–Sun)' : 'calendar month'}. Pool volume sums every executed leg across the full {effectivePeriod} back to April 2021.</p>
  <p class="basis">Multi-day top swaps and chain flows are composed from per-UTC-day rollups of the finalized-block swap ledger (from Oct 29, 2026 onward); earlier {periodPlural} show complete pool volume without historical swap backfills.</p>
  {:else}
  <p class="basis">Swaps rank by THORChain liquidity fees paid, in USD, for swaps started on the selected local day. Value is the input amount once per route; rate is fees ÷ input value. Pool volume counts each executed leg within the same local day; cross-asset swaps touch two pools.</p>
  <p class="basis">Today’s roster adds newly indexed activity in the background and stays cached after the full local day is covered. Older, untracked days may need a one-time build while this panel is open.</p>
  {/if}
  {/if}
</section>

<style>
  .day-detail { border-top: 1px solid var(--term-border); margin-top: 18px; padding-top: 18px; }
  header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
  h3 { margin: 0; font: 12px var(--term-font-mono); } h3 > span:first-child { color: var(--term-accent); }
  .muted, small { color: var(--term-text-3); }
  button { color: var(--term-text-2); font: 11px var(--term-font-mono); border: 1px solid var(--term-border); border-radius: 0; background: transparent; padding: 6px 8px; cursor: pointer; }
  button:hover, a:hover { color: var(--term-accent); }
  button:focus-visible, a:focus-visible, .table-scroll:focus-visible { outline: 2px solid var(--term-accent); outline-offset: 2px; }
  .progress, .basis, .warning { font: 11px/1.7 var(--term-font-mono); color: var(--term-text-3); margin: 10px 0; }
  .progress:empty { display: none; }
  .method-toggle { margin-top: 12px; }
  .deferred-reason { display: block; color: var(--term-amber); overflow-wrap: anywhere; }
  .warning { color: var(--term-amber); }
  .rankings { display: grid; grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr); gap: 24px; }
  .rankings.pool-only { grid-template-columns: minmax(0, 1fr); }
  h4 { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; font: 12px var(--term-font-mono); color: var(--term-text); margin: 16px 0 12px; }
  h4 span { font-size: 11px; color: var(--term-text-3); }
  .table-scroll { overflow: auto; }
  table { border-collapse: collapse; width: 100%; font: 12px var(--term-font-mono); white-space: nowrap; }
  th, td { padding: 11px 8px; text-align: left; border-bottom: 1px solid var(--term-border); font-weight: 400; }
  thead th { font-size: 11px; color: var(--term-text-3); background: var(--term-surface); }
  td:first-child { color: var(--term-text-3); }
  .amount { text-align: right; }
  td.amount { color: var(--term-accent); } td.value { color: var(--term-text-2); }
  tr:hover { background: var(--term-surface-hover); }
  a { color: inherit; text-underline-offset: 3px; } small { display: block; font-size: 11px; margin-top: 4px; }
  .empty { white-space: normal; color: var(--term-text-3); padding: 20px 8px; }
  @media (max-width: 1100px) { .rankings { grid-template-columns: minmax(0, 1fr); gap: 10px; } }
</style>
