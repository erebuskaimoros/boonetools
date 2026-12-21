<script>
  import { formatLocalDateTime } from '../utils/datetime.js';
  import RangeSummary from '../charts/RangeSummary.svelte';
  import { onDestroy, onMount } from 'svelte';
  import { createVisiblePoll } from '../utils/visible-poll.js';
  import { subscribeLiveStream } from '../api/chain-stream.js';
  import { fetchBlockIntervals } from './api.js';
  import {
    buildBlockProductionChartScale,
    chainHeadToBlockIntervalPoint,
    decodeBlockIntervalPayload,
    findNearestBlockProductionPointIndex,
    mergeBlockIntervalPoints,
    projectBlockProductionChartY
  } from './block-production-chart.js';

  /** @type {{
   *   points?: Array<{time?: string, height?: number, seconds_per_block?: number, block_count?: number}>,
   *   live_interval_minutes?: number,
   *   warning?: string
   * } | null} */
  export let history = null;

  const MIN_WIDTH = 320;
  const HEIGHT = 220;
  const LEFT = 52;
  const RIGHT = 18;
  const TOP = 16;
  const BOTTOM = 184;
  const TARGET_SECONDS = 6;
  const Y_TICK_INTERVALS = 4;
  const TOOLTIP_WIDTH = 290;
  const TOOLTIP_HEIGHT = 72;
  const RECONCILE_INTERVAL_MS = 15_000;
  const HEALTHY_REPAIR_INTERVAL_MS = 5 * 60_000;

  let containerWidth = 0;
  let containerHeight = 0;
  // Scale the axes and tooltip with the plot when mobile text is enlarged.
  $: chartWidth = Math.max(MIN_WIDTH, Math.floor((containerWidth || 960) * HEIGHT / (containerHeight || HEIGHT)));

  /** @type {number | null} */
  let activePointIndex = null;
  /** @type {number | null} */
  let zoomStart = null;
  /** @type {number | null} */
  let zoomEnd = null;
  /** @type {number | null} */
  let selectionStartX = null;
  /** @type {number | null} */
  let selectionEndX = null;
  let selecting = false;
  let chartElement;
  let rawPoints = [];
  let rawWarning = '';
  let rawHasGaps = false;
  let rawRequestActive = false;
  let chainStreamConnected = false;
  let chainSubscription = null;
  let reconcileTimer = null;
  let reconnectResyncTimer = null;
  let requestController = null;
  let lastReconciledAt = 0;
  let initialLoadStarted = false;
  let needsReconnectResync = false;

  $: displayHistory = rawPoints.length > 1
    ? {
        points: rawPoints,
        live_interval_minutes: 0,
        warning: rawWarning,
        source: 'liquify-thorchain-block-headers'
      }
    : {
        ...(history || {}),
        warning: rawWarning || history?.warning || ''
      };
  $: historyPoints = displayHistory?.points || [];
  $: allPoints = historyPoints
    .map((point) => ({
      ...point,
      timestamp: Date.parse(point?.time || ''),
      seconds: Number(point?.seconds_per_block),
      blocks: Math.max(0, Number(point?.block_count) || 0)
    }))
    .filter((point) => Number.isFinite(point.timestamp) && Number.isFinite(point.seconds) && point.seconds > 0)
    .sort((left, right) => left.timestamp - right.timestamp);
  $: points = zoomStart === null || zoomEnd === null
    ? allPoints
    : allPoints.filter((point) => point.timestamp >= zoomStart && point.timestamp <= zoomEnd);
  $: startTime = points[0]?.timestamp || 0;
  $: endTime = points.at(-1)?.timestamp || startTime;
  $: totalBlocks = points.reduce((sum, point) => sum + point.blocks, 0);
  $: weightedAverage = totalBlocks > 0
    ? points.reduce((sum, point) => sum + (point.seconds * point.blocks), 0) / totalBlocks
    : 0;
  $: latestSeconds = points.at(-1)?.seconds || 0;
  $: maxSeconds = points.length ? Math.max(...points.map((point) => point.seconds)) : 0;
  $: yScale = buildBlockProductionChartScale(points, {
    targetSeconds: TARGET_SECONDS,
    tickIntervals: Y_TICK_INTERVALS
  });
  $: yTicks = yScale.ticks;
  $: targetY = chartY(TARGET_SECONDS, yScale);
  $: xTicks = buildHourlyTicks(startTime, endTime, chartWidth);
  $: linePath = points.map((point, index) => (
    `${index === 0 ? 'M' : 'L'} ${chartX(point, index, chartWidth).toFixed(2)} ${chartY(point.seconds, yScale).toFixed(2)}`
  )).join(' ');
  $: areaPath = points.length > 1
    ? `${linePath} L ${chartX(points.at(-1), points.length - 1, chartWidth).toFixed(2)} ${BOTTOM} L ${chartX(points[0], 0, chartWidth).toFixed(2)} ${BOTTOM} Z`
    : '';
  $: activePoint = activePointIndex === null ? null : points[activePointIndex] || null;
  $: activePointX = activePoint && activePointIndex !== null
    ? chartX(activePoint, activePointIndex, chartWidth)
    : 0;
  $: activePointY = activePoint ? chartY(activePoint.seconds, yScale) : 0;
  $: tooltipX = Math.max(
    8,
    Math.min(chartWidth - RIGHT - TOOLTIP_WIDTH, activePointX - (TOOLTIP_WIDTH / 2))
  );
  $: tooltipY = activePointY - TOOLTIP_HEIGHT - 12 < TOP
    ? activePointY + 12
    : activePointY - TOOLTIP_HEIGHT - 12;
  $: selectionLeft = selectionStartX === null || selectionEndX === null
    ? 0
    : Math.min(selectionStartX, selectionEndX);
  $: selectionWidth = selectionStartX === null || selectionEndX === null
    ? 0
    : Math.abs(selectionEndX - selectionStartX);

  function scheduleReconnectResync(maxJitterMs = 500) {
    clearTimeout(reconnectResyncTimer);
    const delayMs = 150 + Math.floor(Math.random() * Math.max(1, Math.min(maxJitterMs, 1_500) - 150));
    reconnectResyncTimer = setTimeout(() => {
      reconnectResyncTimer = null;
      loadRawIntervals({ full: rawHasGaps });
    }, delayMs);
  }

  onMount(() => {
    requestController = new AbortController();
    initialLoadStarted = true;
    loadRawIntervals({ full: true });
    chainSubscription = subscribeLiveStream({
      onOpen: () => {
        chainStreamConnected = true;
        // Avoid firing an unjittered duplicate fetch on initial mount when the
        // initial full load is already in flight or freshly completed.
        if (needsReconnectResync || (rawHasGaps && !rawRequestActive && lastReconciledAt > 0)) {
          needsReconnectResync = false;
          scheduleReconnectResync();
        }
      },
      onError: () => {
        chainStreamConnected = false;
        if (initialLoadStarted) needsReconnectResync = true;
      },
      onReset: (reset) => {
        chainStreamConnected = true;
        needsReconnectResync = false;
        scheduleReconnectResync(Number(reset?.resync_jitter_ms) || 500);
      },
      onHead: (head) => {
        chainStreamConnected = true;
        const point = chainHeadToBlockIntervalPoint(head);
        if (!point) return;
        const previousHeight = Number(rawPoints.at(-1)?.height || 0);
        if (previousHeight > 0 && Number(point.height) > previousHeight + 1) {
          rawHasGaps = true;
          loadRawIntervals({ full: true });
        }
        rawPoints = mergeBlockIntervalPoints(rawPoints, [point]);
      }
    });
    reconcileTimer = createVisiblePoll(() => {
      if (!chainStreamConnected || rawHasGaps || Date.now() - lastReconciledAt >= HEALTHY_REPAIR_INTERVAL_MS) {
        return loadRawIntervals({ full: rawHasGaps });
      }
    }, { intervalMs: RECONCILE_INTERVAL_MS, immediate: false });
  });

  onDestroy(() => {
    requestController?.abort();
    clearTimeout(reconnectResyncTimer);
    chainSubscription?.close();
    reconcileTimer?.stop();
  });

  async function loadRawIntervals({ full = false } = {}) {
    if (rawRequestActive || document.visibilityState === 'hidden') return;
    rawRequestActive = true;
    const afterHeight = full ? 0 : Number(rawPoints.at(-1)?.height || 0);
    try {
      const payload = await fetchBlockIntervals({
        hours: 24,
        afterHeight,
        signal: requestController?.signal
      });
      const incoming = decodeBlockIntervalPayload(payload);
      lastReconciledAt = Date.now();
      // Preserve a head received over SSE while a full replay request is in flight.
      rawPoints = mergeBlockIntervalPoints(rawPoints, incoming);
      rawHasGaps = Array.isArray(payload?.gaps) && payload.gaps.length > 0;
      rawWarning = rawHasGaps
        ? `Header repair is filling ${payload.gaps.length} gap${payload.gaps.length === 1 ? '' : 's'} in this window`
        : '';
    } catch (error) {
      if (error?.name !== 'AbortError') {
        rawWarning = rawPoints.length
          ? 'Live replay is reconnecting; showing the last received headers'
          : 'Per-block history is warming up; showing five-minute fallback samples';
      }
    } finally {
      rawRequestActive = false;
    }
  }

  function chartX(point, index, width = chartWidth) {
    const plotWidth = width - LEFT - RIGHT;
    if (endTime <= startTime) return LEFT + (plotWidth * (index / Math.max(1, points.length - 1)));
    return LEFT + (((point.timestamp - startTime) / (endTime - startTime)) * plotWidth);
  }

  function chartY(seconds, scale = yScale) {
    return projectBlockProductionChartY(seconds, {
      min: scale.min,
      max: scale.max,
      top: TOP,
      bottom: BOTTOM
    });
  }

  function formatSeconds(value) {
    if (!Number.isFinite(Number(value)) || Number(value) <= 0) return '-';
    return `${Number(value).toFixed(Number(value) < 10 ? 2 : 1)}s`;
  }

  function buildHourlyTicks(start, end, width = chartWidth) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
    const plotWidth = Math.max(1, width - LEFT - RIGHT);
    const totalHours = Math.max(1, (end - start) / (60 * 60 * 1000));
    const maxLabels = Math.max(2, Math.floor(plotWidth / 48));
    const steps = [1, 2, 3, 4, 6, 8, 12];
    const hourStep = steps.find((step) => totalHours / step <= maxLabels) || 12;

    const firstHour = new Date(start);
    firstHour.setMinutes(0, 0, 0);
    if (firstHour.getTime() < start) firstHour.setHours(firstHour.getHours() + 1);
    if (hourStep > 1) {
      const rem = firstHour.getHours() % hourStep;
      if (rem !== 0) firstHour.setHours(firstHour.getHours() + (hourStep - rem));
    }

    const ticks = [];
    const stepMs = hourStep * 60 * 60 * 1000;
    for (let time = firstHour.getTime(); time <= end && ticks.length < 72; time += stepMs) {
      ticks.push({
        time,
        x: LEFT + (((time - start) / (end - start)) * plotWidth)
      });
    }
    return ticks;
  }

  function formatChartHour(value) {
    const date = new Date(value || 0);
    if (!Number.isFinite(date.getTime())) return '-';
    return date.toLocaleTimeString('en-US', { hour: 'numeric' }).replace(' ', '');
  }

  function formatAxisSeconds(value) {
    if (!Number.isFinite(Number(value))) return '-';
    if (Number(value) === 0) return '0s';
    return `${Number(value).toFixed(1)}s`;
  }

  function formatTooltip(point) {
    const date = new Date(point.timestamp);
    return `${formatLocalDateTime(date)} · ${formatSeconds(point.seconds)} interval · block ${Number(point.height || 0).toLocaleString('en-US')}`;
  }

  function formatTooltipTime(point) {
    return formatLocalDateTime(point.timestamp, { year: undefined, second: undefined });
  }

  function pointerChartX(event) {
    const svg = event.currentTarget.ownerSVGElement || event.currentTarget;
    try {
      const screenTransform = svg.getScreenCTM();
      if (screenTransform) {
        const pointer = svg.createSVGPoint();
        pointer.x = event.clientX;
        pointer.y = event.clientY;
        const chartPointer = pointer.matrixTransform(screenTransform.inverse());
        if (Number.isFinite(chartPointer.x)) {
          return Math.max(LEFT, Math.min(chartWidth - RIGHT, chartPointer.x));
        }
      }
    } catch {
      // Fall back to bounding-box projection when the SVG transform is unavailable.
    }

    const bounds = svg.getBoundingClientRect();
    if (!bounds.width) return LEFT;
    const x = ((event.clientX - bounds.left) / bounds.width) * chartWidth;
    return Math.max(LEFT, Math.min(chartWidth - RIGHT, x));
  }

  function updateChartTooltip(event) {
    if (selecting) return;
    const nearestIndex = findNearestBlockProductionPointIndex(
      points,
      timestampAtX(pointerChartX(event))
    );
    activePointIndex = nearestIndex;
  }

  function hideChartTooltip() {
    if (!selecting) activePointIndex = null;
  }

  function handleWindowMouseMove(event) {
    if (activePointIndex === null || selecting || chartElement?.contains(event.target)) return;
    hideChartTooltip();
  }

  function timestampAtX(x) {
    const plotWidth = chartWidth - LEFT - RIGHT;
    return startTime + (((x - LEFT) / plotWidth) * (endTime - startTime));
  }

  function startZoomSelection(event) {
    if (event.button !== undefined && event.button !== 0) return;
    event.preventDefault();
    activePointIndex = null;
    selecting = true;
    selectionStartX = pointerChartX(event);
    selectionEndX = selectionStartX;
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Selection still works when pointer capture is unavailable (for example, synthetic input).
    }
  }

  function updateZoomSelection(event) {
    if (!selecting) return;
    selectionEndX = pointerChartX(event);
  }

  function finishZoomSelection(event) {
    if (!selecting) return;
    selectionEndX = pointerChartX(event);
    selecting = false;
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // The pointer may already have been released by the browser.
    }

    const left = Math.min(selectionStartX ?? 0, selectionEndX ?? 0);
    const right = Math.max(selectionStartX ?? 0, selectionEndX ?? 0);
    const selectedPoints = right - left >= 18
      ? points.filter((point) => point.timestamp >= timestampAtX(left) && point.timestamp <= timestampAtX(right))
      : [];

    selectionStartX = null;
    selectionEndX = null;
    if (selectedPoints.length < 2) return;

    zoomStart = selectedPoints[0].timestamp;
    zoomEnd = selectedPoints.at(-1).timestamp;
    activePointIndex = null;
  }

  function cancelZoomSelection(event) {
    selecting = false;
    selectionStartX = null;
    selectionEndX = null;
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // The pointer may already have been released by the browser.
    }
  }

  function resetZoom() {
    zoomStart = null;
    zoomEnd = null;
    activePointIndex = null;
    selectionStartX = null;
    selectionEndX = null;
  }

  function formatWindowDuration() {
    const durationMinutes = Math.max(1, Math.round((endTime - startTime) / 60000));
    if (durationMinutes < 60) return `${durationMinutes}M`;
    const hours = Math.floor(durationMinutes / 60);
    const minutes = durationMinutes % 60;
    return minutes ? `${hours}H ${minutes}M` : `${hours}H`;
  }
</script>

<svelte:window on:mousemove={handleWindowMouseMove} />

<section class="block block-production" aria-labelledby="block-production-title">
  <div class="block-title">
    <h2 id="block-production-title"><span>▌</span> Block Interval</h2>
    <div class="window-actions">
      <span class="window-label">{zoomStart === null ? '[LAST 24H]' : `[ZOOMED ${formatWindowDuration()}]`}</span>
      {#if zoomStart !== null}
        <button class="reset-zoom" type="button" on:click={resetZoom}><span>[R]</span> reset zoom</button>
      {/if}
    </div>
  </div>

  <RangeSummary rows={points} bucket="sample" cards={[
    { label: 'Latest block interval', value: points.length ? latestSeconds : null, unit: 's' },
    { label: 'Weighted avg interval', value: totalBlocks ? weightedAverage : null, unit: 's' },
    { label: 'Max sampled interval', value: points.length ? maxSeconds : null, unit: 's' },
    { label: 'Observed blocks', value: points.length ? totalBlocks : null, unit: 'blocks' }
  ]} note="Average is weighted by observed block count, including when samples are grouped. Maximum uses the displayed sample resolution." />

  {#if points.length > 1}
    <div class="chart-scroll">
      <div class="chart-frame" bind:clientWidth={containerWidth} bind:clientHeight={containerHeight}>
        <svg
          bind:this={chartElement}
          viewBox={`0 0 ${chartWidth} ${HEIGHT}`}
          role="img"
          aria-label="Every THORChain block interval in the last 24 hours. Hover anywhere for the nearest block or drag to zoom."
          on:mousemove={updateChartTooltip}
        >
          {#each yTicks as tick}
            <line class="grid-line" x1={LEFT} x2={chartWidth - RIGHT} y1={chartY(tick, yScale)} y2={chartY(tick, yScale)} />
            <text class="axis-label y-label" x={LEFT - 9} y={chartY(tick, yScale) + 3}>{formatAxisSeconds(tick)}</text>
          {/each}

          {#each xTicks as tick}
            <line class="grid-line vertical" x1={tick.x} x2={tick.x} y1={TOP} y2={BOTTOM} />
            <line class="hour-tick" x1={tick.x} x2={tick.x} y1={BOTTOM} y2={BOTTOM + 4} />
            <text class="axis-label x-label" x={tick.x} y={HEIGHT - 11}>{formatChartHour(tick.time)}</text>
          {/each}

          <line class="target-line" x1={LEFT} x2={chartWidth - RIGHT} y1={targetY} y2={targetY} />
          <path class="series-area" d={areaPath}></path>
          <path class="series-line" d={linePath}></path>
          <text class="target-label" x={chartWidth - RIGHT - 4} y={targetY - 6}>6S TARGET</text>

          <rect
            class="zoom-capture"
            x={LEFT}
            y={TOP}
            width={chartWidth - LEFT - RIGHT}
            height={BOTTOM - TOP}
            role="application"
            aria-label="Drag to zoom into a block interval range"
            on:pointerdown={startZoomSelection}
            on:pointermove={updateZoomSelection}
            on:pointerup={finishZoomSelection}
            on:pointercancel={cancelZoomSelection}
          ></rect>

          {#if selecting && selectionWidth > 0}
            <g class="zoom-selection" aria-hidden="true">
              <rect x={selectionLeft} y={TOP} width={selectionWidth} height={BOTTOM - TOP}></rect>
              <line x1={selectionLeft} x2={selectionLeft} y1={TOP} y2={BOTTOM}></line>
              <line x1={selectionLeft + selectionWidth} x2={selectionLeft + selectionWidth} y1={TOP} y2={BOTTOM}></line>
              {#if selectionWidth > 90}
                <text x={selectionLeft + (selectionWidth / 2)} y={TOP + 13}>RELEASE TO ZOOM</text>
              {/if}
            </g>
          {/if}

          {#if activePoint}
            <line class="tooltip-guide" x1={activePointX} x2={activePointX} y1={TOP} y2={BOTTOM}></line>
            <circle class="tooltip-anchor" cx={activePointX} cy={activePointY} r="4"></circle>
            <g class="chart-tooltip" transform={`translate(${tooltipX} ${tooltipY})`} aria-hidden="true">
              <rect width={TOOLTIP_WIDTH} height={TOOLTIP_HEIGHT}></rect>
              <text class="tooltip-time" x="10" y="18">{formatTooltipTime(activePoint)}</text>
              <line x1="10" x2={TOOLTIP_WIDTH - 10} y1="28" y2="28"></line>
              <text class="tooltip-key" x="10" y="44">INTERVAL</text>
              <text class="tooltip-value accent" x="10" y="63">{formatSeconds(activePoint.seconds)}</text>
              <text class="tooltip-key" x="108" y="44">BLOCK</text>
              <text class="tooltip-value" x="108" y="63">{Number(activePoint.height || 0).toLocaleString('en-US')}</text>
              <text class="tooltip-key" x="205" y="44">SOURCE</text>
              <text class="tooltip-value" x="205" y="63">header</text>
            </g>
          {/if}

        </svg>
      </div>
    </div>
  {:else}
    <div class="empty-chart"><span>▓░░░░</span> Collecting block headers...</div>
  {/if}

  <div class="chart-source">
    <span>Liquify / THORChain block headers</span>
    <em>drag to highlight + zoom · {rawPoints.length > 1 ? 'every block' : `${history?.live_interval_minutes || 5}m fallback`} · {chainStreamConnected ? 'live' : 'reconnecting'}</em>
  </div>

  {#if displayHistory?.warning}
    <div class="chart-warning"><span>WRN</span>{displayHistory.warning}</div>
  {/if}
</section>

<style>
  .block {
    margin-bottom: 16px;
    border: 1px solid #1a1a1a;
    background: #0a0a0a;
  }

  .block-title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 44px;
    padding: 0 16px;
    border-bottom: 1px solid #1a1a1a;
  }

  h2 {
    margin: 0;
    color: var(--term-text-body, #e8e8e8);
    font: 700 12px/1.3 'JetBrains Mono', monospace;
    letter-spacing: .08em;
    text-transform: uppercase;
  }

  h2 span { color: #00cc66; }

  .window-label {
    color: var(--term-text-3, #c8c8c8);
    font: 600 11px/1.3 'JetBrains Mono', monospace;
    letter-spacing: .08em;
  }

  .window-actions { display: flex; align-items: center; gap: 10px; }

  .reset-zoom {
    padding: 4px 7px;
    border: 1px solid #1a1a1a;
    background: transparent;
    color: var(--term-text-2, #d8d8d8);
    font: 600 11px/1.3 'JetBrains Mono', monospace;
    text-transform: uppercase;
    cursor: pointer;
  }

  .reset-zoom span { color: #00cc66; }
  .reset-zoom:hover, .reset-zoom:focus-visible { border-color: #00cc66; color: #00cc66; outline: none; }

  .chart-scroll {
    overflow: hidden;
    padding: 8px 12px 0;
  }

  .chart-frame {
    width: 100%;
  }

  svg {
    display: block;
    width: 100%;
    height: 220px;
  }

  .grid-line { stroke: #181818; stroke-width: 1; vector-effect: non-scaling-stroke; }
  .grid-line.vertical { stroke: #121212; }
  .hour-tick { stroke: #333; stroke-width: 1; vector-effect: non-scaling-stroke; pointer-events: none; }
  .target-line { stroke: rgba(212, 160, 23, .6); stroke-width: 1; stroke-dasharray: 5 5; vector-effect: non-scaling-stroke; }
  .target-label { fill: #d4a017; font: 700 11px 'JetBrains Mono', monospace; text-anchor: end; }
  .series-area { fill: rgba(0, 204, 102, .045); }
  .series-line { fill: none; stroke: #00cc66; stroke-width: 1.5; vector-effect: non-scaling-stroke; }
  .series-area, .series-line, .grid-line, .target-line, .target-label { pointer-events: none; }
  .zoom-capture { fill: transparent; touch-action: pan-y; }
  .zoom-selection { pointer-events: none; }
  .zoom-selection rect { fill: rgba(0, 204, 102, .1); stroke: rgba(0, 204, 102, .45); stroke-width: 1; vector-effect: non-scaling-stroke; }
  .zoom-selection line { stroke: #00cc66; stroke-width: 1; vector-effect: non-scaling-stroke; }
  .zoom-selection text { fill: #00cc66; font: 700 11px 'JetBrains Mono', monospace; letter-spacing: .08em; text-anchor: middle; }
  .tooltip-guide { stroke: #333; stroke-width: 1; stroke-dasharray: 2 3; vector-effect: non-scaling-stroke; pointer-events: none; }
  .tooltip-anchor { fill: #00cc66; stroke: #f5f5f5; stroke-width: 1.25; vector-effect: non-scaling-stroke; pointer-events: none; }
  .chart-tooltip { pointer-events: none; }
  .chart-tooltip rect { fill: #060606; stroke: #2a2a2a; stroke-width: 1; vector-effect: non-scaling-stroke; }
  .chart-tooltip line { stroke: #1a1a1a; stroke-width: 1; vector-effect: non-scaling-stroke; }
  .tooltip-time { fill: #f5f5f5; font: 600 12px 'JetBrains Mono', monospace; }
  .tooltip-key { fill: #d8d8d8; font: 700 11px 'JetBrains Mono', monospace; letter-spacing: .04em; }
  .tooltip-value { fill: #ffffff; font: 700 12px 'JetBrains Mono', monospace; }
  .tooltip-value.accent { fill: #00cc66; }
  .axis-label { fill: #c8c8c8; font: 11px 'JetBrains Mono', monospace; }
  .y-label { text-anchor: end; }
  .x-label { font-size: 11px; text-anchor: middle; }

  .empty-chart {
    padding: 34px 16px;
    color: var(--term-text-3, #c8c8c8);
    font: 11px/1.5 'JetBrains Mono', monospace;
  }

  .empty-chart span { margin-right: 8px; color: #00cc66; animation: loader 1.2s steps(5) infinite; }

  .chart-source {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 16px 10px;
    border-top: 1px solid #111;
    color: var(--term-text-4, #bcbcbc);
    font: 11px/1.5 'JetBrains Mono', monospace;
  }

  .chart-source span { color: var(--term-text-2, #d8d8d8); }
  .chart-source em { font-style: normal; }

  .chart-warning {
    margin: 0 16px 12px;
    padding: 9px 10px;
    border: 1px solid #1a1a1a;
    color: var(--term-text-2, #d8d8d8);
    font: 11px/1.5 'JetBrains Mono', monospace;
  }

  .chart-warning span { margin-right: 8px; color: #d4a017; font-weight: 800; }

  @keyframes loader { 50% { opacity: .35; } }

  @media (max-width: 1024px) {
    .block-title, .window-actions { flex-wrap: wrap; gap: .4em; }
    .block-title { min-height: var(--status-touch); padding: .6em .75em; }
    h2 { font-size: var(--status-meta); letter-spacing: .04em; }
    .window-label, .chart-source, .chart-warning, .empty-chart, .reset-zoom,
    .block-production :global(.range-summary dt),
    .block-production :global(.range-summary p) { font-size: var(--status-label); }
    .reset-zoom { min-height: var(--status-touch); }
    .block-production :global(.range-summary dl) { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .block-production :global(.summary-card) { padding: .65em; }
    .block-production :global(.summary-card small) { display: none; }
    .block-production :global(.summary-card dd) { margin: .25em 0 0; font-size: 1.25em; }
    .block-production :global(.range-summary p) { padding: .4em .85em 0; }
    .chart-source { flex-wrap: wrap; gap: .25em 1em; padding: .75em .85em; }
    .target-label { paint-order: stroke; stroke: var(--term-surface); stroke-width: 3px; }
    svg { height: calc(var(--status-body) * 16); }
  }
</style>
