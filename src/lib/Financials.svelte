<script>
  import { onMount, onDestroy } from 'svelte';
  import TerminalAlert from './components/terminal/TerminalAlert.svelte';
  import ProtocolComparison from './protocol-fee-comparison/Comparison.svelte';
  import DayDetail from './financials/DayDetail.svelte';
  import { fetchFinancials } from './financials/api.js';
  import { booneToolsApi } from './api/boonetools.js';
  import { subscribeLiveStream } from './api/chain-stream.js';
  import {
    financialDetailPicker,
    financialMonthPicker,
    financialWeekPicker,
    selectFinancialDetailPeriod
  } from './financials/day-selection.js';
  import { FINANCIALS_HOURLY_RANGES } from '../../shared/financials/hourly.js';
  import { formatLocalDateTime, formatLocalTime, formatLocalHour, localTimeZone } from './utils/datetime.js';
  import {
    FINANCIALS_RANGES, formatFinancialAmount, formatFinancialDay,
    formatFinancialPercent, summarizeFinancials
  } from '../../shared/financials/model.js';

  let range = '30d';
  let grain = 'day';
  let currency = 'usd';
  let payload = null;
  let loading = true;
  let refreshing = false;
  let error = '';
  let hidden = [];
  let zoomWindow = null;
  let request;
  let timer;
  let sseTimer;
  let streamHandle;
  let streamState = { status: 'closed', liveHintsEnabled: false, enabledModels: [] };
  let lastRevision = null;
  let pendingSseRevision = null;
  let sequence = 0;
  let destroyed = false;
  let ChartComponent = null;
  let chartError = '';
  let selectedDetail = null;
  let detailTimeZone = localTimeZone();
  let detailPicker = financialDetailPicker({ timeZone: detailTimeZone });
  let weekPicker = financialWeekPicker();
  let monthPicker = financialMonthPicker();
  function selectPeriod(rawKey, targetGrain = grain, source = 'picker') {
    detailTimeZone = localTimeZone();
    detailPicker = financialDetailPicker({ timeZone: detailTimeZone });
    weekPicker = financialWeekPicker();
    monthPicker = financialMonthPicker();
    selectedDetail = rawKey
      ? selectFinancialDetailPeriod(rawKey, targetGrain, { timeZone: detailTimeZone, source })
      : null;
  }
  let historyPoints = [], historyRequest, historyLoading = false, historyError = '';
  async function loadRollingHistory(ids) {
    if (!ids.length || historyLoading || historyPoints.length) return;
    historyLoading = true; historyError = ''; historyRequest = new AbortController();
    try {
      const result = await fetchFinancials('all', { signal: historyRequest.signal });
      if (!destroyed) historyPoints = result.points || [];
    } catch (failure) { if (failure.name !== 'AbortError') historyError = 'Rolling lookback unavailable; only the loaded range is used.'; }
    finally { historyLoading = false; }
  }

  $: hourly = grain === 'hour';
  $: bucket = hourly ? 'hour' : 'day';
  $: ranges = hourly ? FINANCIALS_HOURLY_RANGES : FINANCIALS_RANGES;
  $: points = payload?.range === range && (payload.bucket || 'day') === bucket ? payload.points : [];
  $: selectedPoints = zoomWindow ? points.filter((row) => row.day >= zoomWindow.startDay && row.day <= zoomWindow.endDay) : points;
  $: summary = summarizeFinancials(selectedPoints, currency);
  $: tablePoints = [...selectedPoints].reverse().slice(0, 30);
  $: hasData = points.some((point) => point.volumeRune !== null || point.incomeRune !== null);
  $: pending = !hourly && payload?.range === range ? payload.bonding?.pending || 0 : 0;
  $: livePoint = selectedPoints.find((point) => point.partial);
  $: sourceDelayed = payload?.stale || payload?.live?.stale;
  $: wsLiveMode = payload?.live?.mode === 'ws-live';
  $: sseHealthy = streamState.status === 'live' && streamState.liveHintsEnabled !== false;
  $: liveThrough = payload?.live?.throughTime || payload?.live?.through || null;
  $: liveThroughHeight = Number.isSafeInteger(payload?.live?.throughHeight) && payload.live.throughHeight > 0
    ? payload.live.throughHeight : null;
  $: liveEmissionsAsOfHeight = !hourly
    && Number.isSafeInteger(payload?.live?.emissionsAsOfHeight)
    && payload.live.emissionsAsOfHeight > 0
    ? payload.live.emissionsAsOfHeight : null;
  $: liveBadgeLabel = loading ? 'LOADING HISTORY'
    : error ? 'SOURCE ERROR'
    : sourceDelayed ? 'SOURCE DELAYED'
    : wsLiveMode ? 'LIVE · WS' : 'LIVE · 5 MIN BUCKETS';
  $: sseTagLabel = streamState.status === 'live'
    ? (streamState.liveHintsEnabled !== false ? 'SSE' : 'POLL')
    : streamState.status === 'reconnecting' ? 'RECONNECTING'
    : streamState.status === 'connecting' ? 'CONNECTING' : 'POLL';
  $: amount = (value, compact = true) => formatFinancialAmount(value, currency, compact);
  $: observationUnit = hourly ? 'hours' : 'days';
  $: latestPrice = selectedPoints.findLast(point => point.runePriceUsd !== null)?.runePriceUsd;

  /**
   * @param {string} targetRange
   * @param {{ signal?: AbortSignal, bucket?: string, noCache?: boolean }} [options]
   */
  async function fetchFinancialsSnapshot(targetRange, { signal = undefined, bucket: targetBucket = 'day', noCache = false } = {}) {
    if (!noCache) return fetchFinancials(targetRange, { signal, bucket: targetBucket });
    const query = { range: targetRange, ...(targetBucket === 'hour' ? { bucket: targetBucket } : {}) };
    if (import.meta.env.DEV) {
      const response = await fetch(`/__financials?${new URLSearchParams(query)}`, { signal, cache: 'no-cache' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Financials returned HTTP ${response.status}`);
      return data;
    }
    return booneToolsApi.get('/financials', {
      query,
      signal,
      cache: 'no-cache',
      errorMessage: ({ response }) => `Financials snapshot failed (${response.status})`
    });
  }

  function scheduleSseRefresh(delayMs) {
    if (destroyed || sseTimer) return;
    sseTimer = setTimeout(() => {
      sseTimer = null;
      if (!destroyed && document.visibilityState === 'visible') {
        load(true, { noCache: true });
      }
    }, delayMs);
  }

  onMount(() => {
    loadChart();
    // Subscribe BEFORE initial HTTP fetch so committed revisions during mount are never missed.
    streamHandle = subscribeLiveStream({
      models: ['financials:all:v1'],
      onStateChange: (next) => {
        if (!destroyed) streamState = next;
      },
      onModelReady: (event) => {
        if (destroyed) return;
        if (event?.revision && event.revision === lastRevision) return;
        if (document.visibilityState !== 'visible') {
          pendingSseRevision = event?.revision || 'pending';
          return;
        }
        scheduleSseRefresh(150 + Math.floor(Math.random() * 351));
      },
      onReset: (reset) => {
        if (destroyed) return;
        if (document.visibilityState !== 'visible') {
          pendingSseRevision = 'reset';
          return;
        }
        const maxJitter = Math.max(500, Math.min(Number(reset?.resync_jitter_ms) || 500, 3500));
        scheduleSseRefresh(150 + Math.floor(Math.random() * (maxJitter - 150 + 1)));
      }
    });
    load();
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        const forceNoCache = Boolean(pendingSseRevision);
        pendingSseRevision = null;
        load(true, { noCache: forceNoCache });
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  });
  onDestroy(() => {
    destroyed = true;
    streamHandle?.close();
    historyRequest?.abort();
    sequence++;
    clearTimeout(timer);
    clearTimeout(sseTimer);
    request?.abort();
  });

  async function loadChart() {
    chartError = '';
    try {
      const module = await import('./financials/Chart.svelte');
      if (!destroyed) ChartComponent = module.default;
    } catch (failure) {
      if (!destroyed) chartError = failure.message || 'Chart could not be loaded.';
    }
  }

  async function load(silent = false, { noCache = false } = {}) {
    detailTimeZone = localTimeZone();
    detailPicker = financialDetailPicker({ timeZone: detailTimeZone });
    weekPicker = financialWeekPicker();
    monthPicker = financialMonthPicker();
    const id = ++sequence;
    request?.abort();
    request = new AbortController();
    clearTimeout(timer);
    clearTimeout(sseTimer);
    sseTimer = null;
    if (!silent) loading = payload?.range !== range || !payload?.points?.length;
    refreshing = true;
    error = '';
    try {
      const data = await fetchFinancialsSnapshot(range, {
        signal: request.signal,
        bucket: grain === 'hour' ? 'hour' : 'day',
        noCache
      });
      if (id !== sequence || destroyed) return;
      const sameWindow = payload?.range === data.range && payload?.bucket === data.bucket;
      payload = data;
      if (data?.model_revision) lastRevision = data.model_revision;
      pendingSseRevision = null;
      loading = false;
      if (!sameWindow) zoomWindow = null;
    } catch (failure) {
      if (failure.name !== 'AbortError' && id === sequence) error = failure.message || 'Protocol history could not be loaded';
    } finally {
      if (id === sequence && !destroyed) {
        loading = false;
        refreshing = false;
        const fallbackInterval = payload?.bonding?.pending || payload?.live?.bondPending
          ? 5000
          : (sseHealthy ? 60_000 : 30_000);
        timer = setTimeout(() => {
          if (document.visibilityState === 'visible') load(true);
          else scheduleVisibleRefresh();
        }, fallbackInterval);
      }
    }
  }

  function scheduleVisibleRefresh() {
    if (destroyed) return;
    timer = setTimeout(() => {
      if (document.visibilityState === 'visible') load(true);
      else scheduleVisibleRefresh();
    }, 5000);
  }

  function selectRange(next) {
    if (next === range) return;
    range = next;
    selectedDetail = null;
    zoomWindow = null;
    load();
  }

  function selectGrain(next) {
    if (next === grain) return;
    const sourceChanged = (next === 'hour') !== (grain === 'hour');
    grain = next;
    selectedDetail = null;
    if (sourceChanged) {
      range = next === 'hour' ? '24h' : '30d';
      zoomWindow = null;
      load();
    }
  }

  function selectCurrency(next) {
    if (next === currency) return;
    currency = next;
    zoomWindow = null;
  }

</script>

<svelte:head>
  <title>THORChain Financials | BooneTools</title>
  <meta name="description" content="THORChain daily swap volume, system income, RUNE price, bonding APR, and daily top swaps and pools." />
  {#if import.meta.env.DEV}<meta name="robots" content="noindex" />{/if}
</svelte:head>

<main class="financials">
  <div class="command-line">
    <span><span class="prompt">$</span> financials <span class="argument">--protocol thorchain</span></span>
    <div class="command-actions">
      {#if import.meta.env.DEV}<span class="dev-tag">DEV PREVIEW</span>{/if}
      <button class="bracket-button" on:click={() => load(false, { noCache: true })} disabled={refreshing}><span>[R]</span> refresh</button>
    </div>
  </div>

  <header class="page-heading">
    <div>
      <h1>FINANCIALS<span class="cursor" aria-hidden="true">_</span></h1>
      <p>THORChain volume, system income, RUNE price, and bonding returns.</p>
    </div>
    <div class="source-state" class:stale={sourceDelayed || Boolean(error)} aria-live="polite">
      <span><i class:live={!loading && !sourceDelayed && !error}></i>{liveBadgeLabel}{#if !loading} <span class="stream-tag" class:reconnecting={streamState.status === 'reconnecting'}>[{sseTagLabel}]</span>{/if}</span>
      <small>{#if liveThrough}Updated through {formatLocalTime(liveThrough)}{#if liveThroughHeight} · #{liveThroughHeight.toLocaleString('en-US')}{/if}{:else}{hourly ? 'Waiting for hourly observations' : wsLiveMode ? 'Waiting for today’s first finalized block' : 'Waiting for today’s first complete bucket'}{/if}{#if liveEmissionsAsOfHeight && (!liveThroughHeight || liveEmissionsAsOfHeight < liveThroughHeight)} · Emissions #{liveEmissionsAsOfHeight.toLocaleString('en-US')}{/if}</small>
    </div>
  </header>

  {#if error}
    <TerminalAlert tone="err" tag="ERR">{error} <button class="inline-action" on:click={() => load(false, { noCache: true })}>retry</button></TerminalAlert>
  {/if}
  {#if payload?.stale && (!hourly || payload.error || payload.asOf)}
    <TerminalAlert tone="warn" tag="DATA">The history source is delayed. Last indexed: {payload.asOf ? formatLocalDateTime(payload.asOf) : 'unknown'}. {payload.error}</TerminalAlert>
  {/if}
  {#if payload?.live?.stale && !hourly}
    <TerminalAlert tone="warn" tag="LIVE">Today’s feed is delayed; showing the last verified totals. {payload.live.error}</TerminalAlert>
  {/if}

  <section class="metric-grid" aria-label="Selected range summary" aria-busy={loading}>
    <div class="metric">
      <span class="metric-index">01 <span>{zoomWindow ? 'ZOOMED RANGE' : 'SELECTED RANGE'}</span></span>
      <h2>SWAP VOLUME</h2><strong class="volume-value">{amount(summary.volume.value)}</strong>
      <small>{summary.volume.days} / {summary.days} {observationUnit} observed{livePoint ? hourly ? ' · current hour partial' : ' · today partial' : ''}</small>
    </div>
    <div class="metric">
      <span class="metric-index">02 <span>POST-REVSHARE</span></span>
      <h2>SYSTEM INCOME</h2><strong class="income-value">{amount(summary.income.value)}</strong>
      <small>{summary.income.days} / {summary.days} {observationUnit} observed{livePoint ? hourly ? ' · current hour partial' : ' · today partial' : ''}</small>
    </div>
    <div class="metric">
      <span class="metric-index">03 <span>{hourly ? 'HOURLY' : 'DAILY'} AVERAGE</span></span>
      <h2>INCOME / {hourly ? 'HOUR' : 'DAY'}</h2><strong>{amount(summary.averageDailyIncome)}</strong>
      <small>Across {summary.averageIncomeDays} completed {observationUnit}</small>
    </div>
    <div class="metric">
      <span class="metric-index">04 <span>{hourly ? 'LATEST OBSERVATION' : 'DAILY ANNUALIZED RATE'}</span></span>
      <h2>{hourly ? 'RUNE PRICE' : 'AVG BONDING APR'}</h2><strong class="apr-value">{hourly ? formatFinancialAmount(latestPrice, 'usd', false) : formatFinancialPercent(summary.averageApr)}</strong>
      <small>{#if hourly}USD · latest observed hour in view{:else}{summary.averageAprDays} / {summary.completedDays} completed days{/if}</small>
    </div>
  </section>

  <section class="chart-panel" aria-labelledby="financial-chart-title">
    <div class="panel-heading">
      <h2 id="financial-chart-title"><span aria-hidden="true">▌</span> PROTOCOL FINANCIALS</h2>
      <div class="chart-controls">
        <div class="button-group" aria-label="Chart range">
          {#each ranges as item}
            <button class:active={range === item.id} aria-pressed={range === item.id} on:click={() => selectRange(item.id)}>{item.label}</button>
          {/each}
        </div>
        <div class="button-group currency-toggle" aria-label="Chart currency">
          <button class:active={currency === 'usd'} aria-pressed={currency === 'usd'} on:click={() => selectCurrency('usd')}>USD</button>
          <button class:active={currency === 'rune'} aria-pressed={currency === 'rune'} on:click={() => selectCurrency('rune')}>RUNE</button>
        </div>
      </div>
    </div>
    <div class="chart-toolbar">

      {#if zoomWindow}<button class="bracket-button" on:click={() => zoomWindow = null}><span>[↺]</span> reset zoom</button>{/if}
    </div>

    {#if chartError}
      <TerminalAlert tone="err" tag="ERR">{chartError} <button class="inline-action" on:click={loadChart}>retry chart</button></TerminalAlert>
    {:else if ChartComponent}
      {#if !hourly && (historyLoading || historyError)}<p class="muted-text">{historyError || 'Loading rolling-average lookback…'}</p>{/if}
      <svelte:component this={ChartComponent} {points} {historyPoints} {grain} onGrainChange={selectGrain} onRollingChange={loadRollingHistory} {currency} {hidden} {zoomWindow} {loading} {hasData} liveThrottleMs={15_000} onZoom={(window) => zoomWindow = window} onSelect={(key, targetGrain) => selectPeriod(key, targetGrain, 'chart')} />
    {:else}
      <div class="chart-loading" role="status">Loading chart renderer…</div>
    {/if}
    <div class="chart-footer">
      <span>{(hourly ? formatLocalHour : formatFinancialDay)(selectedPoints[0]?.day)} → {(hourly ? formatLocalHour : formatFinancialDay)(selectedPoints.at(-1)?.day)} <span class="muted-text">· {hourly ? `${localTimeZone()} · hour starts` : grain === 'week' ? 'UTC weeks (Mon–Sun)' : grain === 'month' ? 'UTC months' : 'UTC days'}</span></span>
      <span>Independent scales <span class="muted-text">·</span> Drag or pinch to zoom</span>
    </div>
    <div class="day-picker">
      {#if grain === 'hour'}
        <label for="financial-detail-day">Click an hourly bar or choose an hour</label>
        <select id="financial-detail-day" value={selectedDetail?.period === 'hour' ? selectedDetail.start : ''}
          disabled={!hasData} on:change={event => selectPeriod(event.currentTarget.value, 'hour', 'picker')}>
          <option value="">Select an hour in view…</option>
          {#each [...points].reverse() as pt (pt.day)}
            <option value={pt.day.replace('.000Z', 'Z')}>{formatLocalHour(pt.day, { year: 'numeric', timeZone: detailTimeZone })}{pt.partial ? ' · live' : ''}</option>
          {/each}
        </select>
        <span class="muted-text">Top swaps, pools &amp; flows · {detailTimeZone}</span>
      {:else if grain === 'week'}
        <label for="financial-detail-day">Click a weekly bar or choose any date in a week</label>
        <input id="financial-detail-day" type="date" value={selectedDetail?.period === 'week' ? selectedDetail.start : ''} min={weekPicker.min} max={weekPicker.max}
          disabled={!hasData} on:change={event => selectPeriod(event.currentTarget.value, 'week', 'picker')} />
        <span class="muted-text">UTC Mon–Sun · Top pools (all history), swaps &amp; flows (Oct 29, 2026+)</span>
      {:else if grain === 'month'}
        <label for="financial-detail-day">Click a monthly bar or choose a month</label>
        <input id="financial-detail-day" type="month" value={selectedDetail?.period === 'month' ? selectedDetail.start : ''} min={monthPicker.min} max={monthPicker.max}
          disabled={!hasData} on:change={event => selectPeriod(event.currentTarget.value, 'month', 'picker')} />
        <span class="muted-text">UTC month · Top pools (all history), swaps &amp; flows (Oct 29, 2026+)</span>
      {:else}
        <label for="financial-detail-day">Click a daily bar or choose a local day</label>
        <input id="financial-detail-day" type="date" value={selectedDetail?.period === 'day' ? selectedDetail.start : ''} min={detailPicker.min} max={detailPicker.max}
          disabled={!hasData} on:change={event => selectPeriod(event.currentTarget.value, 'day', 'picker')} />
        <span class="muted-text">Top swaps, pools &amp; flows · {detailTimeZone}</span>
      {/if}
    </div>
    {#if selectedDetail}{#key `${selectedDetail.period}:${selectedDetail.start}:${selectedDetail.timeZone}`}<DayDetail period={selectedDetail.period} start={selectedDetail.start} endDay={selectedDetail.endDay || ''} day={selectedDetail.start} timeZone={selectedDetail.timeZone} onClose={() => selectedDetail = null} />{/key}{/if}
    {#if livePoint}
      <div class="live-note"><span>{hourly ? 'CURRENT HOUR' : 'TODAY'} · IN PROGRESS</span>
        {#if liveThrough}
          Through {formatLocalDateTime(liveThrough)}{#if liveThroughHeight} (#{liveThroughHeight.toLocaleString('en-US')}){/if}{#if !hourly} · APR run rate {formatFinancialPercent(livePoint.bondingApr)}{/if}{#if liveEmissionsAsOfHeight} · Emissions verified #{liveEmissionsAsOfHeight.toLocaleString('en-US')}{/if}
        {:else}{wsLiveMode ? 'Waiting for the first finalized block.' : 'Waiting for the first completed five-minute bucket.'}{/if}
        <small>{hourly ? 'Hour starts are shown in your timezone. UTC-aligned buckets include the current partial hour; averages use completed hours only.' : wsLiveMode ? 'Updates live (~15s) from finalized WebSocket blocks. The current UTC day is included in totals; daily averages use completed days only.' : 'Checks every 30 seconds. The current UTC day is included in totals; daily averages use completed days only.'}</small>
      </div>
    {/if}
    {#if pending}
      <div class="coverage-note" role="status">Loading historical bonds · {summary.aprDays} / {summary.days} APR days ready. APR becomes available as snapshots arrive.</div>
    {:else if !hourly && hasData && summary.aprDays < summary.days}
      <div class="coverage-note">Bonding APR is available for {summary.aprDays} / {summary.days} days. Gaps indicate unavailable historical validator state.</div>
    {/if}
    {#if hasData && (summary.income.days < summary.days || summary.volume.days < summary.days)}
      <div class="coverage-note">Some {hourly ? 'hourly' : 'daily'} values are missing. Totals and averages include only observed {observationUnit}.</div>
    {/if}
  </section>

  <ProtocolComparison />

  <section class="methodology" aria-label="Metric definitions">
    <div><h2><span class="volume-value">01</span> VOLUME</h2><p>Executed swap volume across every pool, including trade, secured, and synth swaps. Cross-asset swaps contribute both pool legs.</p></div>
    <div><h2><span class="income-value">02</span> SYSTEM INCOME</h2><p>Midgard’s retained earnings after REVSHARE. The daily hover breakdown is gross liquidity fees + Reserve emissions − REVSHARE + a separately disclosed reconciliation adjustment. Emissions use historical Reserve balances and the protocol formula; REVSHARE uses finalized payouts. Missing coverage stays unavailable. USD income uses each day’s or hour’s closing RUNE price, or the latest covered five-minute price for a partial bucket. Swap USD uses prices at execution.</p></div>
    <div><h2><span class="apr-value">03</span> RUNE PRICE / BONDING APR</h2><p>The green line defaults to closing RUNE price in USD; weekly and monthly views use the last observation. Switch to APR for daily node rewards ÷ closing active bond × 365. Today’s APR estimate scales rewards by the elapsed covered time, using a bond snapshot at the same cutoff. Snapshots reflect bonds, unbonds, and active-set changes; balances are not time-weighted. Excludes individual fees and performance adjustments.</p></div>
  </section>

  {#if hasData}
    <details class="daily-data">
      <summary>{hourly ? 'HOURLY' : 'DAILY'} DATA <span>[{tablePoints.length} most recent {observationUnit} in view]</span></summary>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users need to scroll the data table.) -->
      <div class="table-scroll" tabindex="0" role="region" aria-label={`${hourly ? 'Hourly' : 'Daily'} financials table`}>
        <table>
          <thead><tr><th scope="col">{hourly ? `HOUR · ${localTimeZone()}` : 'DAY · UTC'}</th><th scope="col">VOLUME · {currency.toUpperCase()}</th><th scope="col">SYSTEM INCOME · {currency.toUpperCase()}</th><th scope="col">{hourly ? 'RUNE PRICE · USD' : 'BONDING APR'}</th></tr></thead>
          <tbody>{#each tablePoints as row}<tr class:partial={row.partial}><th scope="row"><button class="inline-action" on:click={() => selectPeriod(hourly ? row.day : row.day.slice(0, 10), hourly ? 'hour' : 'day', 'table')} aria-label={`Show top swaps, pools, and flows for ${hourly ? formatLocalHour(row.day, { timeZoneName: 'short' }) : row.day}`}>{hourly ? formatLocalHour(row.day, { timeZoneName: 'short' }) : row.day}</button>{#if row.partial}<span class="partial-label">LIVE / PARTIAL</span>{/if}</th><td>{amount(currency === 'usd' ? row.volumeUsd : row.volumeRune, false)}</td><td>{amount(currency === 'usd' ? row.incomeUsd : row.incomeRune, false)}</td><td class="apr-value">{hourly ? formatFinancialAmount(row.runePriceUsd, 'usd', false) : formatFinancialPercent(row.bondingApr)}{!hourly && row.partial ? ' est.' : ''}</td></tr>{/each}</tbody>
        </table>
      </div>
    </details>
  {/if}

  <footer class="data-source">SOURCES <a href="https://gateway.liquify.com/chain/thorchain_midgard/v2/doc" target="_blank" rel="noreferrer">Midgard</a> + height-verified THORNode state and finalized events via Liquify <span>·</span> Mainnet history from 13 Apr 2021</footer>
</main>

<style>
  .financials { max-width: 1440px; margin: 0 auto; padding: 24px 24px 56px; color: var(--term-text-body); font-family: var(--term-font-mono); }
  .financials :global(*) { font-family: inherit; }
  .day-picker { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 14px; font-size: 11px; }
  .day-picker input, .day-picker select { color-scheme: dark; border: 1px solid var(--term-border); border-radius: 0; padding: 6px; background: var(--term-surface); color: var(--term-text-body); font: 12px var(--term-font-mono); }
  .day-picker input:focus-visible, .day-picker select:focus-visible { outline: 2px solid var(--term-accent); outline-offset: 2px; }
  .command-line, .command-actions, .chart-controls, .panel-heading, .chart-toolbar, .chart-footer { display: flex; align-items: center; gap: 12px; }
  .command-line { justify-content: space-between; border-bottom: 1px solid var(--term-border); padding-bottom: 14px; font-family: var(--term-font-mono); font-size: 12px; }
  .prompt, .cursor, .panel-heading h2 > span, .metric-index, .bracket-button > span { color: var(--term-accent); }
  .argument, .muted-text { color: var(--term-text-4); }
  .dev-tag { padding: 3px 7px; border: 1px solid var(--term-border); color: var(--term-amber); font-size: 11px; }
  button, summary, .source-state, h1, h2, .metric, .chart-footer, .coverage-note, .data-source, table { font-family: var(--term-font-mono); }
  button { cursor: pointer; border-radius: 0; background: transparent; color: var(--term-text-2); transition: border-color .15s ease, color .15s ease; }
  button:focus-visible, summary:focus-visible, .table-scroll:focus-visible { outline: 2px solid var(--term-accent); outline-offset: 3px; }
  button:disabled { cursor: wait; opacity: .65; }
  .bracket-button { border: 1px solid var(--term-border); font-size: 11px; padding: 6px 10px; }
  .bracket-button:hover, .button-group button:hover { border-color: var(--term-accent); color: var(--term-accent); }
  .page-heading { display: flex; justify-content: space-between; align-items: center; gap: 20px; margin: 28px 0 24px; }
  h1 { margin: 0; color: var(--term-text); font-size: 30px; font-weight: 800; letter-spacing: .06em; line-height: 1.1; }
  .cursor { animation: blink 1s steps(1) infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  .page-heading p { margin: 10px 0 0; color: var(--term-text-3); font-size: 14px; font-family: var(--term-font-body); }
  .source-state { display: grid; gap: 8px; text-align: right; font-size: 11px; white-space: nowrap; }
  .source-state > span { color: var(--term-accent); }
  .source-state.stale > span { color: var(--term-amber); }
  .source-state i { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: currentColor; margin-right: 8px; }
  .source-state i.live { animation: live-pulse 2s infinite; }
  .stream-tag { color: var(--term-text-4); font-size: 10px; letter-spacing: .06em; }
  .stream-tag.reconnecting { color: var(--term-amber); }
  @keyframes live-pulse { 50% { opacity: .45; } }
  .source-state small { font-size: 11px; color: var(--term-text-3); }
  .metric-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); border: 1px solid var(--term-border); background: var(--term-surface); margin-bottom: 24px; }
  .metric { min-width: 0; padding: 16px 18px; border-right: 1px solid var(--term-border); }
  .metric:last-child { border-right: 0; }
  .metric-index { display: flex; gap: 10px; align-items: center; font-size: 10px; font-weight: 700; }
  .metric-index > span { color: var(--term-text-4); letter-spacing: .04em; }
  .metric h2 { font-size: 11px; letter-spacing: .08em; margin: 16px 0 10px; font-weight: 600; }
  .metric strong { display: block; color: var(--term-text); font-size: 26px; font-weight: 800; }
  .metric small { display: block; margin-top: 10px; color: var(--term-text-4); font-size: 11px; }
  .volume-value { color: var(--term-info) !important; }
  .income-value { color: var(--term-amber) !important; }
  .apr-value { color: var(--term-accent) !important; }
  .chart-panel { border: 1px solid var(--term-border); background: var(--term-surface); padding: 20px; }
  .panel-heading { justify-content: space-between; flex-wrap: wrap; }
  .panel-heading h2 { margin: 0; font-size: 13px; letter-spacing: .08em; }
  .button-group { display: flex; }
  .button-group button { padding: 7px 11px; border: 1px solid var(--term-border); font-size: 11px; font-weight: 600; margin-left: -1px; }
  .button-group button.active { border-color: var(--term-accent); color: var(--term-accent); background: var(--term-accent-soft); z-index: 1; }
  .chart-toolbar { justify-content: space-between; min-height: 52px; margin: 6px 0; }
  .chart-loading { display: grid; place-items: center; height: 430px; color: var(--term-text-3); font-size: 12px; }
  .chart-footer { justify-content: space-between; flex-wrap: wrap; border-top: 1px solid var(--term-border); padding-top: 14px; margin-top: 16px; font-size: 11px; color: var(--term-text-3); }
  .coverage-note { margin-top: 14px; padding-top: 12px; border-top: 1px dashed var(--term-border); color: var(--term-text-3); font-size: 11px; line-height: 1.6; }
  .live-note { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--term-border); font-size: 11px; line-height: 1.8; color: var(--term-text-2); }
  .live-note > span { color: var(--term-accent); margin-right: 12px; }
  .live-note small { display: block; font-size: 11px; color: var(--term-text-3); }
  .partial-label { display: block; font-size: 11px; color: var(--term-accent); margin-top: 5px; }
  tr.partial { background: var(--term-accent-soft); }
  .methodology { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 24px; padding: 24px 0; }
  .methodology h2 { font-size: 11px; letter-spacing: .08em; margin: 0 0 10px; }
  .methodology h2 span { margin-right: 6px; }
  .methodology p { font-size: 13px; line-height: 1.65; color: var(--term-text-3); margin: 0; font-family: var(--term-font-body); }
  .daily-data { border-top: 1px solid var(--term-border); border-bottom: 1px solid var(--term-border); }
  .daily-data summary { cursor: pointer; padding: 16px 0; font-size: 11px; font-weight: 600; letter-spacing: .04em; }
  .daily-data summary span { margin-left: 12px; color: var(--term-text-4); font-weight: 400; }
  .table-scroll { overflow: auto; max-height: 430px; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; white-space: nowrap; }
  td, th { text-align: right; padding: 12px; border-bottom: 1px solid var(--term-border); font-weight: 400; }
  td:first-child, th:first-child { text-align: left; }
  thead th { color: var(--term-text-3); font-size: 11px; background: var(--term-surface); position: sticky; top: 0; }
  tbody tr:hover { background: var(--term-surface-hover); }
  .data-source { display: flex; flex-wrap: wrap; gap: 8px; font-size: 11px; color: var(--term-text-4); margin-top: 24px; line-height: 1.6; }
  .data-source a { color: var(--term-text-2); text-decoration: underline; text-underline-offset: 3px; }
  .inline-action { border: 0; text-decoration: underline; font-size: 12px; }
  @media (max-width: 1050px) {
    .metric { padding: 14px; }
    .metric-index > span { font-size: 10px; }
    .metric strong { font-size: 23px; }
  }
  @media (max-width: 700px) {
    .financials { padding: 12px 16px 56px; }
    .argument { display: none; }
    .command-line, .command-actions { flex-wrap: wrap; gap: 8px; }
    .button-group button, .bracket-button { min-height: 40px; }
    .metric { padding: 10px; }
    .page-heading { align-items: flex-start; flex-direction: column; margin: 14px 0; }
    .source-state { text-align: left; }
    .metric-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .metric:nth-child(2) { border-right: 0; }
    .metric:nth-child(-n+2) { border-bottom: 1px solid var(--term-border); }
    .metric-index > span { font-size: 10px; letter-spacing: 0; }
    .metric-index { gap: 6px; }
    .metric strong { font-size: clamp(18px, 5.6vw, 24px); }
    .chart-panel { padding: 16px 10px; }
    .chart-controls { gap: 12px; flex-wrap: wrap; }
    .button-group button { padding: 7px 10px; }
    .chart-toolbar { align-items: flex-start; flex-direction: column; gap: 2px; margin: 14px 0; }
    .chart-loading { height: 360px; }
    .chart-footer { gap: 10px; line-height: 1.6; }
    .methodology { grid-template-columns: 1fr; gap: 20px; }
    .daily-data summary span { display: block; margin: 8px 0 0 15px; }
  }
  @media (prefers-reduced-motion: reduce) { .cursor, .source-state i.live { animation: none; } }
</style>
