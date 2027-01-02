<script>
  import { createEventDispatcher, onDestroy } from 'svelte';
  import Chart from 'chart.js/auto';
  import EventTimeSeriesChart from '../charts/EventTimeSeriesChart.svelte';
  import CurrencySelector from '../components/CurrencySelector.svelte';
  import {
    currentCurrency,
    exchangeRates,
    currencyConfig,
    formatCurrencyCompact,
    getCurrencySymbol,
    fetchHistoricalRates,
    interpolateRate
  } from '../stores/currency.js';
  import { formatNumber, simplifyNumber } from '../utils/formatting.js';
  import { fromBaseUnit } from '../utils/blockchain.js';
  import { loadBondHistory } from './data.js';
  import { churnCsvRows, churnEarnedRune, combineChurnHistories, isBondEvent, mergeBondTxMaps } from './bond-history.js';
  import {
    buildBondHistoryChartModel,
    formatChurnBarLabel,
    resolveBondHistoryZoomRange,
    selectBarLabelIndices,
    sliceBondHistoryChartModel
  } from './bond-history-chart.js';
  import { addressUrl, shortAddr } from './format.js';

  /** Bonded THOR addresses in view; several merge into one portfolio history. */
  export let addresses = [];
  export let hasOperator = false;
  export let pendingBondRewardRune = 0;
  export let pendingOperatorFeeRune = 0;
  export let liveBondRune = 0;
  export let runePriceUsd = 0;
  $: showOperatorFee = hasOperator || history.some((row) => row.operatorFee > 0);
  $: showBondSlash = history.some((row) => row.bondSlash > 0);
  /** Who the history covers, for the block header and download names. */
  export let scope = '';
  export let fileTag = 'portfolio';
  export let refreshKey = 0;
  export let refreshing = false;
  /** Bind the exact displayed history into the Bond tab's summary cards. */
  export let history = [];
  export let loading = false;
  export let loaded = false;
  export let error = '';

  const PAGE_SIZE = 20;
  const dispatch = createEventDispatcher();
  const ADD_COLOR = '#5588cc';
  const REMOVE_COLOR = '#cc4444';

  let includeHistorical = false;
  let txMap = {};
  let hasHistorical = false;
  let requestId = 0;
  let requestedScope = '';
  let requestedAddressKey = '';
  let requestedRefreshKey;

  let canvas;
  let chart;
  /** currency → fetched rate points; replaced (not mutated) so the chart and table redraw. */
  let historicalRates = {};
  let page = 1;
  let historyHidden = [];
  let historyGrain = 'native';
  let nativeZoomRange = null;
  let calendarZoomWindow = null;
  let dragSelect = null;
  let copyState = '';
  let shareUrl = '';
  let copyRequestId = 0;

  $: addressKey = [...new Set(addresses)].sort().join(',');
  $: load(addressKey, includeHistorical, refreshKey);
  $: reversed = [...history].reverse();
  $: totalPages = Math.max(1, Math.ceil(reversed.length / PAGE_SIZE));
  $: if (page > totalPages) page = 1;
  $: paged = reversed.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  $: if (loaded && history.length && $currentCurrency !== 'USD' && !historicalRates[$currentCurrency]) loadHistoricalRates($currentCurrency);
  $: fullChartModel = buildBondHistoryChartModel(history, {
    pendingBondRewardRune,
    pendingOperatorFeeRune,
    liveBondRune,
    runePriceUsd,
    convertValue: (usdValue, entry) => convertChurnValue(usdValue, entry, $currentCurrency, $exchangeRates, historicalRates),
    convertLiveUsd: (usdValue) => convertLiveUsd(usdValue, $currentCurrency, $exchangeRates)
  });
  $: chartModel = sliceBondHistoryChartModel(fullChartModel, nativeZoomRange);
  $: canZoom = historyGrain === 'native' ? fullChartModel.points.length > 1 : calendarRows.length > 1;
  $: activeZoomLabel = historyGrain === 'native'
    ? (chartModel.isZoomed ? chartModel.rangeLabel : '')
    : (calendarZoomWindow ? `${calendarZoomWindow.startDay} — ${calendarZoomWindow.endDay}` : '');
  $: drawChart(canvas, chartModel, $currentCurrency, showOperatorFee);
  $: decimals = (currencyConfig[$currentCurrency] || {}).decimals || 0;
  $: calendarRows = history.map((entry, index) => ({
    time: entry.date.toISOString(),
    rune: fromBaseUnit(entry.runeStack),
    value: convertChurnValue(entry.usdValue, entry, $currentCurrency, $exchangeRates, historicalRates),
    reward: index === 0 ? 0 : fromBaseUnit(churnEarnedRune(entry))
  }));
  $: rewardSeriesLabel = showOperatorFee ? 'CHURN EARNINGS' : 'BOND REWARD';
  $: calendarMetrics = [
    {
      id: 'rune', label: 'RUNE STACK', mark: 'line', color: '#18e078', value: (row) => row.rune,
      reduce: 'last', aggregate: 'last',
      format: (value) => `${simplifyNumber(value)} ᚱ`,
      tooltipFormat: (value) => `${formatNumber(value, { maximumFractionDigits: 2 })} RUNE`
    },
    {
      id: 'value', label: `${$currentCurrency} VALUE`, mark: 'line', color: '#f2be36', value: (row) => row.value,
      reduce: 'last', aggregate: 'last',
      format: (value) => formatCurrencyCompact(value, $currentCurrency),
      // Values already use each churn's historical rate; formatting must not convert again.
      tooltipFormat: (value) => getCurrencySymbol($currentCurrency) + formatNumber(value, {
        minimumFractionDigits: (currencyConfig[$currentCurrency] || currencyConfig.USD).preciseDecimals,
        maximumFractionDigits: (currencyConfig[$currentCurrency] || currencyConfig.USD).preciseDecimals
      })
    },
    {
      id: 'reward', label: rewardSeriesLabel, mark: 'bar', color: '#18e078', fill: 'rgba(24, 201, 122, 0.56)',
      value: (row) => row.reward,
      reduce: 'sum', aggregate: 'sum', baseline: 'signed',
      format: (value) => `${simplifyNumber(value)} ᚱ`,
      tooltipFormat: (value) => `${value > 0 ? '+' : ''}${formatNumber(value, { maximumFractionDigits: 2 })} RUNE`
    }
  ];
  $: if (chart) {
    const showBars = !historyHidden.includes('reward');
    chart.setDatasetVisibility(0, !historyHidden.includes('rune'));
    chart.setDatasetVisibility(1, !historyHidden.includes('value'));
    chart.setDatasetVisibility(2, showBars);
    chart.setDatasetVisibility(3, showBars);
    chart.data.datasets[0].fill = !showBars;
    chart.data.datasets[1].fill = !showBars;
    chart.update('none');
  }

  async function load(key, historical, refreshTrigger) {
    const id = ++requestId;
    const nextScope = `${key}|${historical}`;
    // Remounts and scope changes can reuse the cache. A refresh of this
    // already-visible scope explicitly requests a new backend snapshot.
    const fresh = requestedScope === nextScope && requestedRefreshKey !== undefined && requestedRefreshKey !== refreshTrigger;
    requestedRefreshKey = refreshTrigger;
    if (requestedScope !== nextScope) {
      history = [];
      txMap = {};
      loaded = false;
      historicalRates = {};
      nativeZoomRange = null;
      calendarZoomWindow = null;
      dragSelect = null;
      page = 1;
      copyState = '';
      shareUrl = '';
      copyRequestId += 1;
      requestedScope = nextScope;
    }
    if (requestedAddressKey !== key) {
      hasHistorical = false;
      requestedAddressKey = key;
    }
    error = '';
    const list = key ? key.split(',') : [];
    if (!list.length) {
      history = [];
      loaded = false;
      loading = false;
      hasHistorical = false;
      return;
    }
    loading = true;
    const isInitialScopeLoad = !loaded;
    const partialResults = new Array(list.length);
    const settled = await Promise.allSettled(list.map((address, index) => (
      loadBondHistory(address, { includeHistorical: historical, fresh }).then((value) => {
        if (id === requestId && isInitialScopeLoad) {
          partialResults[index] = value;
          const ready = partialResults.filter(Boolean);
          if (ready.length > 0) {
            history = combineChurnHistories(ready.map((result) => result.history));
            txMap = mergeBondTxMaps(ready.map((result) => result.txMap));
            hasHistorical = ready.some((result) => result.hasHistorical);
          }
        }
        return value;
      })
    )));
    if (id !== requestId) return;
    const results = settled.filter((item) => item.status === 'fulfilled').map((item) => item.value);
    const failed = settled.flatMap((item, index) => (item.status === 'rejected' ? [`…${list[index].slice(-4)}: ${item.reason?.message || item.reason}`] : []));
    if (results.length || !history.length) {
      history = combineChurnHistories(results.map((result) => result.history));
      txMap = mergeBondTxMaps(results.map((result) => result.txMap));
      historicalRates = {};
    }
    hasHistorical = results.some((result) => result.hasHistorical) || (failed.length > 0 && hasHistorical);
    error = failed.length
      ? `${results.length === 0 && history.length ? 'history refresh failed' : 'history unavailable'} for ${failed.join('; ')}${results.length === 0 && history.length ? '; showing previous history' : ''}`
      : '';
    loading = false;
    loaded = true;
  }

  async function copyLink() {
    const id = ++copyRequestId;
    const url = new URL(window.location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set('addresses', addresses.join(','));
    url.searchParams.set('tab', 'bond');
    if ($currentCurrency !== 'USD') url.searchParams.set('currency', $currentCurrency);
    shareUrl = url.toString();
    copyState = 'copying';
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(shareUrl);
      if (id === copyRequestId) copyState = 'copied';
    } catch {
      if (id === copyRequestId) copyState = 'failed';
    }
  }

  // ---- currency conversion (same precedence as the classic Bond Tracker) ----

  async function loadHistoricalRates(currency) {
    if (currency === 'USD' || historicalRates[currency] || !history.length) return;
    const id = requestId;
    const points = await fetchHistoricalRates(currency, history[0].timestampSec, Math.floor(Date.now() / 1000));
    if (id !== requestId) return;
    historicalRates = { ...historicalRates, [currency]: points };
  }

  /** USD → selected currency at the churn's own date: stored rate, then fetched history, then today's rate. */
  function convertChurnValue(usdValue, entry, currency, rates, rateHistory) {
    if (currency === 'USD' || !rates?.USD) return usdValue;
    const isFiat = ['EUR', 'GBP', 'JPY'].includes(currency);

    if (entry.ratesJson) {
      if (isFiat && entry.ratesJson[currency] && entry.runePrice > 0) {
        return usdValue * (entry.ratesJson[currency] / entry.runePrice);
      }
      const assetUsd = entry.ratesJson[`${currency}_USD`];
      if (assetUsd) return usdValue / assetUsd;
      if (entry.ratesJson[currency]) return usdValue * (entry.ratesJson[currency] / entry.runePrice);
    }

    const points = rateHistory[currency];
    if (points?.length) {
      if (isFiat) {
        const rate = interpolateRate(points, entry.timestampSec, true);
        if (rate?.fiat && rate?.usd) return usdValue * (rate.fiat / rate.usd);
      } else {
        const assetUsdPrice = interpolateRate(points, entry.timestampSec, false);
        if (assetUsdPrice > 0) return usdValue / assetUsdPrice;
      }
    }

    return rates[currency] ? usdValue * (rates[currency] / rates.USD) : usdValue;
  }

  function convertLiveUsd(usdValue, currency, rates) {
    if (currency === 'USD' || !rates?.USD) return usdValue;
    return rates[currency] ? usdValue * (rates[currency] / rates.USD) : usdValue;
  }

  function resetZoom() {
    dragSelect = null;
    if (historyGrain === 'native') {
      nativeZoomRange = null;
      chart?.draw();
    } else {
      calendarZoomWindow = null;
    }
  }

  function canvasOffset(event) {
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function startDragZoom(event) {
    if (!chart || historyGrain !== 'native' || chartModel.points.length <= 1) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const pos = canvasOffset(event);
    const area = chart.chartArea;
    if (!pos || !area) return;
    if (pos.x < area.left || pos.x > area.right || pos.y < area.top || pos.y > area.bottom) return;
    dragSelect = { startX: pos.x, currentX: pos.x, pointerId: event.pointerId };
    event.currentTarget?.setPointerCapture?.(event.pointerId);
  }

  function moveDragZoom(event) {
    if (!dragSelect || dragSelect.pointerId !== event.pointerId || !chart) return;
    const pos = canvasOffset(event);
    const area = chart.chartArea;
    if (!pos || !area) return;
    const clampedX = Math.max(area.left, Math.min(area.right, pos.x));
    dragSelect = { ...dragSelect, currentX: clampedX };
    if (Math.abs(dragSelect.currentX - dragSelect.startX) >= 4) {
      chart.tooltip?.setActiveElements?.([], { x: 0, y: 0 });
      chart.setActiveElements?.([]);
    }
    chart.draw();
  }

  function cancelDragZoom() {
    if (!dragSelect) return;
    dragSelect = null;
    chart?.draw();
  }

  function finishDragZoom(event) {
    if (!dragSelect || dragSelect.pointerId !== event.pointerId) return;
    event.currentTarget?.releasePointerCapture?.(event.pointerId);
    const { startX, currentX } = dragSelect;
    dragSelect = null;
    if (!chart) return;
    const area = chart.chartArea;
    const scale = chart.scales?.x;
    if (!area || !scale || Math.abs(currentX - startX) < 8) {
      chart.draw();
      return;
    }
    const left = Math.max(area.left, Math.min(startX, currentX));
    const right = Math.min(area.right, Math.max(startX, currentX));
    const localMin = scale.getValueForPixel(left);
    const localMax = scale.getValueForPixel(right);
    const currentSlice = chartModel.isZoomed ? { start: chartModel.rangeStart, end: chartModel.rangeEnd } : null;
    const nextRange = resolveBondHistoryZoomRange(fullChartModel.points.length, currentSlice, localMin, localMax);
    const sameAsCurrent = (!nextRange && !nativeZoomRange)
      || (nextRange && nativeZoomRange && nextRange.start === nativeZoomRange.start && nextRange.end === nativeZoomRange.end);
    if (sameAsCurrent) {
      chart.draw();
      return;
    }
    nativeZoomRange = nextRange;
  }

  function handleWindowKeydown(event) {
    if (event.key === 'Escape' && dragSelect) cancelDragZoom();
  }

  // ---- chart ----

  function drawChart(element, model, currency, includeOpFee) {
    chart?.destroy();
    chart = null;
    const points = model?.points || [];
    if (!element || !points.length) return;
    const config = currencyConfig[currency] || currencyConfig.USD;
    const sym = getCurrencySymbol(currency);
    const bondEvents = points.map((point) => point.bondChange);
    const pointColor = points.map((point) => (
      point.isPending ? '#0a0a0a'
        : point.bondChange > 0 ? ADD_COLOR
        : point.bondChange < 0 ? REMOVE_COLOR
        : '#18e078'
    ));
    const pointBorder = points.map((point) => (
      point.isPending ? '#18e078'
        : point.bondChange > 0 ? ADD_COLOR
        : point.bondChange < 0 ? REMOVE_COLOR
        : '#18e078'
    ));
    const showBarsInitial = !historyHidden.includes('reward');
    const rewardLabel = includeOpFee ? 'CHURN EARNINGS' : 'BOND REWARD';

    // Crisp zero baseline for the per-churn earnings bars.
    const barZeroBaseline = {
      id: 'barZeroBaseline',
      beforeDatasetsDraw(instance) {
        if (!model.hasBars) return;
        if (!instance.isDatasetVisible(2) && !instance.isDatasetVisible(3)) return;
        const yBar = instance.scales?.yBar;
        if (!yBar) return;
        const yZero = yBar.getPixelForValue(0);
        const { ctx, chartArea } = instance;
        if (!Number.isFinite(yZero) || yZero < chartArea.top || yZero > chartArea.bottom) return;
        ctx.save();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(chartArea.left, Math.round(yZero) + 0.5);
        ctx.lineTo(chartArea.right, Math.round(yZero) + 0.5);
        ctx.stroke();
        ctx.restore();
      }
    };

    // Direct numeric labels above notable positive bars and below negative bars.
    const barValueLabels = {
      id: 'barValueLabels',
      afterDatasetsDraw(instance) {
        if (!model.hasBars) return;
        const posVisible = instance.isDatasetVisible(2);
        const negVisible = instance.isDatasetVisible(3);
        if (!posVisible && !negVisible) return;
        const posBars = instance.getDatasetMeta(2)?.data || [];
        const negBars = instance.getDatasetMeta(3)?.data || [];
        const xCoords = points.map((_, idx) => posBars[idx]?.x ?? negBars[idx]?.x);
        const { positiveIndices, negativeIndices } = selectBarLabelIndices(points, xCoords, { minGapPx: 30 });
        const { ctx, chartArea } = instance;
        ctx.save();
        ctx.font = "600 10px 'JetBrains Mono', monospace";
        ctx.textAlign = 'center';

        if (posVisible) {
          ctx.textBaseline = 'bottom';
          for (const index of positiveIndices) {
            const bar = posBars[index];
            const point = points[index];
            if (!bar || !point || point.positiveRune == null) continue;
            const text = formatChurnBarLabel(point.positiveRune);
            if (!text) continue;
            ctx.fillStyle = point.isPending ? '#e8f5ee' : '#dcdcdc';
            const y = Math.max(chartArea.top + 11, bar.y - 5);
            ctx.fillText(text, bar.x, y);
          }
        }

        if (negVisible) {
          ctx.textBaseline = 'top';
          ctx.fillStyle = '#f2be36';
          for (const index of negativeIndices) {
            const bar = negBars[index];
            const point = points[index];
            if (!bar || !point || point.negativeRune == null) continue;
            const text = formatChurnBarLabel(point.negativeRune);
            if (!text) continue;
            const y = Math.min(chartArea.bottom - 11, bar.y + 4);
            ctx.fillText(text, bar.x, y);
          }
        }
        ctx.restore();
      }
    };

    // Label the latest value at the end of each visible line, cleanly left of any Pending bar.
    const lastPointLabel = {
      id: 'lastPointLabel',
      afterDatasetsDraw(instance) {
        const { ctx, chartArea } = instance;
        const placed = [];
        const lastIndex = points.length - 1;
        const pendingBar = instance.isDatasetVisible(2) && points[lastIndex]?.positiveRune != null
          ? instance.getDatasetMeta(2)?.data?.[lastIndex]
          : null;
        const halfBar = pendingBar ? Math.max(10, (pendingBar.width || 24) / 2) : 0;

        [0, 1].forEach((index) => {
          const dataset = instance.data.datasets[index];
          const point = instance.getDatasetMeta(index)?.data?.at(-1);
          if (!dataset || !point || !instance.isDatasetVisible(index)) return;
          const value = dataset.data.at(-1);
          if (!Number.isFinite(Number(value))) return;
          const isRune = dataset.yAxisID === 'y';
          const text = isRune
            ? `${formatNumber(value, { maximumFractionDigits: 0 })} ᚱ`
            : sym + formatNumber(value, { maximumFractionDigits: config.decimals });
          ctx.save();
          ctx.font = "600 11px 'JetBrains Mono', monospace";
          ctx.fillStyle = isRune ? '#18e078' : '#f2be36';
          ctx.textAlign = 'right';
          ctx.textBaseline = 'middle';
          let labelY = Math.max(chartArea.top + 10, Math.min(chartArea.bottom - 10, point.y - 11));
          for (const other of placed) {
            if (Math.abs(labelY - other.y) < 14) {
              labelY = other.y + 15 <= chartArea.bottom - 10 ? other.y + 15 : Math.max(chartArea.top + 10, other.y - 15);
            }
          }
          placed.push({ y: labelY });
          const labelX = Math.max(
            chartArea.left + ctx.measureText(text).width + 4,
            point.x - (halfBar > 0 ? halfBar + 8 : 10)
          );
          ctx.fillText(text, labelX, labelY);
          ctx.restore();
        });
      }
    };
    // Translucent emerald highlight box while the user drags horizontally to zoom.
    const dragZoomHighlight = {
      id: 'dragZoomHighlight',
      afterDraw(instance) {
        if (!dragSelect) return;
        const { ctx, chartArea } = instance;
        if (!chartArea) return;
        const left = Math.max(chartArea.left, Math.min(dragSelect.startX, dragSelect.currentX));
        const right = Math.min(chartArea.right, Math.max(dragSelect.startX, dragSelect.currentX));
        const width = right - left;
        if (width < 4) return;
        const height = chartArea.bottom - chartArea.top;
        ctx.save();
        ctx.fillStyle = 'rgba(24, 224, 120, 0.14)';
        ctx.fillRect(left, chartArea.top, width, height);
        ctx.strokeStyle = 'rgba(24, 224, 120, 0.72)';
        ctx.lineWidth = 1;
        ctx.strokeRect(
          Math.round(left) + 0.5,
          Math.round(chartArea.top) + 0.5,
          Math.max(1, Math.round(width) - 1),
          Math.max(1, Math.round(height) - 1)
        );
        ctx.restore();
      }
    };

    const mono = (size, weight) => ({ family: "'JetBrains Mono', monospace", size, ...(weight ? { weight } : {}) });

    chart = new Chart(element, {
      type: 'line',
      plugins: [barZeroBaseline, barValueLabels, lastPointLabel, dragZoomHighlight],
      data: {
        labels: points.map((point) => point.label),
        datasets: [
          {
            type: 'line',
            label: 'RUNE STACK',
            data: points.map((point) => point.runeStack),
            borderColor: '#18e078',
            backgroundColor: 'rgba(24, 224, 120, 0.05)',
            fill: !showBarsInitial,
            hidden: historyHidden.includes('rune'),
            tension: 0.22,
            yAxisID: 'y',
            order: 0,
            pointRadius: (ctx) => (points[ctx.dataIndex]?.isPending ? 3.5 : 2.5),
            pointHoverRadius: 5,
            pointBackgroundColor: pointColor,
            pointBorderColor: pointBorder,
            pointBorderWidth: (ctx) => (points[ctx.dataIndex]?.isPending ? 2 : 0),
            borderWidth: 2,
            segment: {
              borderColor: (ctx) => {
                if (points[ctx.p1DataIndex]?.isPending) return 'rgba(24, 224, 120, 0.85)';
                const change = bondEvents[ctx.p1DataIndex];
                return change > 0 ? ADD_COLOR : change < 0 ? REMOVE_COLOR : undefined;
              },
              borderWidth: (ctx) => (bondEvents[ctx.p1DataIndex] !== 0 ? 2.5 : undefined),
              borderDash: (ctx) => (points[ctx.p1DataIndex]?.isPending ? [4, 3] : undefined)
            }
          },
          {
            type: 'line',
            label: `${currency} VALUE`,
            data: points.map((point) => point.currencyValue),
            borderColor: '#f2be36',
            backgroundColor: 'rgba(242, 190, 54, 0.05)',
            fill: !showBarsInitial,
            hidden: historyHidden.includes('value'),
            tension: 0.22,
            yAxisID: 'y1',
            order: 1,
            pointRadius: (ctx) => (points[ctx.dataIndex]?.isPending ? 3.5 : 2),
            pointHoverRadius: 5,
            pointBackgroundColor: (ctx) => (points[ctx.dataIndex]?.isPending ? '#0a0a0a' : '#f2be36'),
            pointBorderColor: '#f2be36',
            pointBorderWidth: (ctx) => (points[ctx.dataIndex]?.isPending ? 2 : 0),
            borderWidth: 1.75,
            segment: {
              borderDash: (ctx) => (points[ctx.p1DataIndex]?.isPending ? [4, 3] : undefined)
            }
          },
          {
            type: 'bar',
            label: rewardLabel,
            data: points.map((point) => point.positiveRune),
            yAxisID: 'yBar',
            order: 3,
            grouped: false,
            hidden: !showBarsInitial,
            barPercentage: 0.62,
            categoryPercentage: 0.78,
            maxBarThickness: 34,
            borderRadius: { topLeft: 2, topRight: 2 },
            borderSkipped: 'bottom',
            backgroundColor: (ctx) => (points[ctx.dataIndex]?.isPending ? 'rgba(24, 201, 122, 0.26)' : 'rgba(24, 201, 122, 0.56)'),
            hoverBackgroundColor: (ctx) => (points[ctx.dataIndex]?.isPending ? 'rgba(24, 224, 120, 0.42)' : 'rgba(24, 224, 120, 0.76)'),
            borderColor: (ctx) => (points[ctx.dataIndex]?.isPending ? 'rgba(24, 224, 120, 0.72)' : 'rgba(24, 224, 120, 0.85)'),
            borderWidth: 1
          },
          {
            type: 'bar',
            label: 'BOND SLASH',
            data: points.map((point) => point.negativeRune),
            yAxisID: 'yBar',
            order: 3,
            grouped: false,
            hidden: !showBarsInitial,
            barPercentage: 0.62,
            categoryPercentage: 0.78,
            maxBarThickness: 34,
            borderRadius: { bottomLeft: 2, bottomRight: 2 },
            borderSkipped: 'top',
            backgroundColor: 'rgba(242, 190, 54, 0.82)',
            hoverBackgroundColor: '#f2be36',
            borderColor: '#f2be36',
            borderWidth: 1
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        layout: {
          padding: { top: 18 }
        },
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: {
            grid: { display: false },
            ticks: {
              maxRotation: 0,
              autoSkip: true,
              color: (ctx) => (points[ctx.tick?.value]?.isPending ? '#f2be36' : '#c8c8c8'),
              font: (ctx) => (points[ctx.tick?.value]?.isPending ? mono(11, 700) : mono(11))
            },
            beforeFit: (axis) => {
              if (!model.hasPending || !axis.ticks?.length) return;
              const lastIdx = points.length - 1;
              if (axis.ticks[axis.ticks.length - 1]?.value === lastIdx) return;
              const prevTick = axis.ticks[axis.ticks.length - 1];
              const lastPixel = axis.getPixelForValue(lastIdx);
              const prevPixel = prevTick != null ? axis.getPixelForValue(prevTick.value) : -Infinity;
              const pendingTick = { value: lastIdx, label: 'Pending' };
              if (Number.isFinite(lastPixel) && Number.isFinite(prevPixel) && (lastPixel - prevPixel) < 58) {
                axis.ticks[axis.ticks.length - 1] = pendingTick;
              } else {
                axis.ticks.push(pendingTick);
              }
            },
            border: { color: '#1a1a1a' }
          },
          y: {
            type: 'linear',
            position: 'left',
            grid: { color: 'rgba(255, 255, 255, 0.04)', lineWidth: 0.5 },
            border: { color: '#1a1a1a' },
            ticks: { color: '#18e078', font: mono(11), callback: (value) => `${simplifyNumber(Number(value))} ᚱ` }
          },
          y1: {
            type: 'linear',
            position: 'right',
            grid: { drawOnChartArea: false },
            border: { color: '#1a1a1a' },
            ticks: { color: '#f2be36', font: mono(11), callback: (value) => formatCurrencyCompact(Number(value), currency) }
          },
          yBar: {
            type: 'linear',
            position: 'left',
            display: false,
            min: model.barAxisBounds.min,
            max: model.barAxisBounds.max,
            grid: { drawOnChartArea: false }
          }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#111111',
            borderColor: '#2a2a2a',
            borderWidth: 1,
            titleFont: mono(12, 700),
            bodyFont: mono(12, 500),
            titleColor: '#fff',
            bodyColor: '#f5f5f5',
            padding: 10,
            filter: (item) => {
              const linesVisible = item.chart.isDatasetVisible(0) || item.chart.isDatasetVisible(1);
              if (linesVisible) return item.datasetIndex < 2;
              const point = points[item.dataIndex];
              return item.datasetIndex === 2 || (item.datasetIndex === 3 && point?.positiveRune == null);
            },
            callbacks: {
              title: (items) => {
                const idx = items[0]?.dataIndex;
                return idx != null && points[idx] ? points[idx].tooltipTitle : '';
              },
              label: (context) => {
                const point = points[context.dataIndex];
                if (context.datasetIndex >= 2) {
                  const val = point?.bondRewardRune ?? Number(context.raw);
                  const signed = `${val >= 0 ? '+' : '-'}${formatNumber(Math.abs(val), { maximumFractionDigits: 2 })} ᚱ`;
                  return ` ${point?.isPending ? 'PENDING REWARD' : 'BOND REWARD'}: ${signed}`;
                }
                const prefix = point?.isPending ? 'PROJ ' : '';
                return context.dataset.yAxisID === 'y'
                  ? ` ${prefix}STACK: ${formatNumber(Number(context.raw), { maximumFractionDigits: 1 })} ᚱ`
                  : ` ${prefix}VALUE: ${sym}${formatNumber(Number(context.raw), { maximumFractionDigits: config.decimals })}`;
              },
              afterBody: (items) => {
                if (!items.length) return '';
                const point = points[items[0].dataIndex];
                if (!point) return '';
                const hasBarOnlyTooltip = items.every((item) => item.datasetIndex >= 2);
                const lines = [];
                const fmtSigned = (value) => `${value >= 0 ? '+' : '-'}${formatNumber(Math.abs(value), { maximumFractionDigits: 2 })} ᚱ`;
                if (point.positiveRune != null || point.negativeRune != null || point.isPending) {
                  if (!hasBarOnlyTooltip) {
                    lines.push(` ${point.isPending ? 'PENDING REWARD' : 'BOND REWARD'}: ${fmtSigned(point.bondRewardRune)}`);
                  }
                  if (point.bondSlashRune > 0) {
                    lines.push(` BOND SLASH: -${formatNumber(point.bondSlashRune, { maximumFractionDigits: 2 })} ᚱ`);
                  }
                  if (includeOpFee && point.operatorFeeRune != null && point.operatorFeeRune > 0) {
                    lines.push(` OPERATOR FEE: ${fmtSigned(point.operatorFeeRune)}`);
                  }
                  if (point.bondSlashRune > 0 || (includeOpFee && point.operatorFeeRune != null && point.operatorFeeRune > 0)) {
                    lines.push(` NET EARNED: ${fmtSigned(point.netEarnedRune)}`);
                  }
                  lines.push(` CUMULATIVE NET: ${fmtSigned(point.cumulativeNetRune)}`);
                }
                if (point.bondChange) {
                  const amount = formatNumber(fromBaseUnit(Math.abs(point.bondChange)), { maximumFractionDigits: 1 });
                  lines.push(` ${point.bondChange > 0 ? 'BOND ADD' : 'BOND REMOVE'}: ${point.bondChange > 0 ? '+' : '-'}${amount} ᚱ`);
                }
                return lines.length ? `\n${lines.join('\n')}` : '';
              }
            }
          }
        }
      }
    });
  }

  // ---- downloads ----

  function download(separator, extension, mimeType) {
    const rows = churnCsvRows(history, showOperatorFee, showBondSlash);
    const headers = Object.keys(rows[0]);
    const content = [headers.join(separator), ...rows.map((row) => headers.map((key) => row[key]).join(separator))].join('\n');
    const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `bond-churns-${fileTag}.${extension}`;
    link.click();
    URL.revokeObjectURL(url);
  }

  /** Page numbers near the current page plus both ends, with gaps elided (classic pager). */
  function pageButtons(current, total) {
    return Array.from({ length: total }, (_, index) => index + 1)
      .map((number) => (total <= 7 || number === 1 || number === total || Math.abs(number - current) <= 1 ? number
        : (number === 2 && current > 3) || (number === total - 1 && current < total - 2) ? '…' : null))
      .filter((item) => item !== null);
  }

  onDestroy(() => {
    requestId += 1;
    copyRequestId += 1;
    chart?.destroy();
  });
</script>

<svelte:window on:keydown={handleWindowKeydown} />

<section class="block">
  <div class="block-head">
    <div class="block-title"><span class="title-marker">▌</span><h2>bond history</h2></div>
    <div class="block-actions">
      <span class="block-meta">[{scope}{loaded && history.length ? ` · last ${history.length} churns` : ''}]</span>
      {#if hasHistorical || includeHistorical}
        <button
          class="range-btn"
          class:active={includeHistorical}
          aria-pressed={includeHistorical}
          title="Include bond history from nodes these addresses have since left"
          on:click={() => (includeHistorical = !includeHistorical)}
        >past nodes</button>
      {/if}
      <CurrencySelector />
      <button class="row-btn" on:click={() => dispatch('refresh')} disabled={refreshing || loading} title="Refresh bonds and history">{refreshing || loading ? 'refreshing' : 'refresh'}</button>
      {#if addresses.length}
        <button class="row-btn" on:click={copyLink} disabled={copyState === 'copying'} title="Copy a link to these addresses and currency">{copyState === 'copied' ? 'copied' : 'copy link'}</button>
        {#if addresses.length === 1}
          <a class="row-btn" href={addressUrl(addresses[0])} target="_blank" rel="noopener noreferrer" title="View address in THORChain explorer">explorer ↗</a>
        {:else}
          <details class="explorer-menu">
            <summary class="row-btn">explorers ↗</summary>
            <div class="explorer-links">
              {#each addresses as address}
                <a href={addressUrl(address)} target="_blank" rel="noopener noreferrer" title={address}>{shortAddr(address)} ↗</a>
              {/each}
            </div>
          </details>
        {/if}
      {/if}
    </div>
  </div>

  {#if copyState === 'copied'}<p class="hint history-note" role="status">Link copied.</p>
  {:else if copyState === 'failed'}
    <label class="copy-fallback">Could not copy automatically. Select and copy this link:
      <input readonly value={shareUrl} aria-label="Share link" on:focus={(event) => event.currentTarget.select()} />
    </label>
  {/if}
  {#if error}<p class="hint warn-text history-note">{error}</p>{/if}
  {#if history.length}
    {#if loading}<p class="loader history-note" role="status">▓░░░░ refreshing bond history</p>{/if}
    <EventTimeSeriesChart events={calendarRows} metrics={calendarMetrics} bind:hidden={historyHidden}
      bind:grain={historyGrain} bind:zoomWindow={calendarZoomWindow}
      ariaLabel="Bond history calendar closing observations">
      <div slot="legend-extra" class="earnings-legend-extra">
        {#if chartModel.hasNegative}
          <span class="extra-swatch"><i class="swatch-neg" aria-hidden="true"></i>BOND SLASH</span>
        {/if}
        {#if chartModel.hasPending}
          <span class="extra-swatch"><i class="swatch-pending" aria-hidden="true"></i>PENDING</span>
        {/if}
        {#if chartModel.hasBars}
          <span
            class="net-sum"
            title={chartModel.hasPending
              ? `${chartModel.isZoomed ? 'Selected range · ' : ''}Completed: ${chartModel.completedNetRune >= 0 ? '+' : '-'}${formatNumber(Math.abs(chartModel.completedNetRune), { maximumFractionDigits: 2 })} ᚱ · Pending: ${chartModel.pendingNetRune >= 0 ? '+' : '-'}${formatNumber(Math.abs(chartModel.pendingNetRune), { maximumFractionDigits: 2 })} ᚱ`
              : `${chartModel.isZoomed ? 'Net earnings across selected range' : 'Cumulative net earnings across displayed churns'}`}
          >Σ {chartModel.cumulativeNetRune >= 0 ? '+' : '-'}{formatNumber(Math.abs(chartModel.cumulativeNetRune), { maximumFractionDigits: 2 })} ᚱ</span>
        {/if}
      </div>
      <div slot="controls" class="zoom-controls">
        {#if activeZoomLabel}
          <span class="zoom-window">{activeZoomLabel}</span>
          <button type="button" class="zoom-reset" on:click={resetZoom}>[reset zoom]</button>
        {:else if canZoom}
          <span class="zoom-hint">drag to zoom</span>
        {/if}
      </div>
      <div class="chart-box history-chart" class:zoomable={canZoom}>
        <canvas
          bind:this={canvas}
          on:pointerdown={startDragZoom}
          on:pointermove={moveDragZoom}
          on:pointerup={finishDragZoom}
          on:pointercancel={cancelDragZoom}
          on:dblclick={resetZoom}
          aria-label="Bond history by churn"
        ></canvas>
      </div>
    </EventTimeSeriesChart>
  {:else}
    <div class="chart-box history-chart">
    {#if loading || !loaded && addresses.length}
      <p class="loader chart-note">▓░░░░ loading bond history</p>
    {:else if error}
      <p class="hint chart-note">Bond history unavailable.</p>
    {:else}
      <p class="hint chart-note">No bond history found.</p>
    {/if}
    </div>
  {/if}
</section>

<style>
  .explorer-menu { position: relative; }
  .explorer-links {
    position: absolute; right: 0; top: calc(100% + 6px); z-index: 4;
    display: grid; gap: 8px; padding: 12px; border: 1px solid var(--pt-border);
    background: var(--pt-surface); min-width: max-content;
  }
  .explorer-links a { font: 11px var(--pt-mono); color: var(--pt-muted); }
  .explorer-links a:hover { color: var(--pt-accent); }
  .copy-fallback { display: grid; gap: 6px; margin-bottom: 12px; color: var(--pt-dim); font: 11px/1.6 var(--pt-mono); }
  .copy-fallback input { width: 100%; padding: 6px 8px; border: 1px solid var(--pt-border); color: var(--pt-text); background: var(--pt-surface); font: inherit; }
  .earnings-legend-extra {
    display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px 14px;
    font: 11px var(--term-font-mono, var(--pt-mono));
  }
  .extra-swatch {
    display: inline-flex; align-items: center; gap: 7px; color: var(--term-text-3, var(--pt-dim));
  }
  .extra-swatch i { display: inline-block; width: 10px; height: 10px; box-sizing: border-box; }
  .swatch-neg { background: rgba(242, 190, 54, 0.82); border: 1px solid #f2be36; }
  .swatch-pending { background: rgba(24, 201, 122, 0.26); border: 1px solid rgba(24, 224, 120, 0.72); }
  .net-sum { color: #b49eff; font-weight: 700; letter-spacing: 0.02em; }
  .slash-cell { color: var(--term-amber, #f2be36); }
  .zoom-controls {
    margin-left: auto; display: inline-flex; flex-wrap: wrap; align-items: center; gap: 8px;
    font: 11px var(--term-font-mono, var(--pt-mono));
  }
  .zoom-hint { color: var(--term-text-3, var(--pt-dim)); }
  .zoom-window { color: var(--term-text-body, var(--pt-muted)); }
  .zoom-reset {
    color: var(--term-accent, var(--pt-accent)); background: transparent;
    border: 1px solid rgba(24, 224, 120, 0.45); border-radius: 0;
    min-height: 32px; padding: 4px 8px; font: inherit; cursor: pointer;
  }
  .zoom-reset:hover { background: rgba(24, 224, 120, 0.1); border-color: var(--term-accent, var(--pt-accent)); }
  .zoom-reset:focus-visible { outline: 1px solid var(--term-accent, var(--pt-accent)); outline-offset: 2px; }
  .history-chart.zoomable { user-select: none; -webkit-user-select: none; }
  .history-chart.zoomable canvas { cursor: crosshair; touch-action: pan-y; }
  @media (max-width: 640px) {
    .zoom-reset { min-height: 40px; }
  }
</style>

<section class="block">
  <div class="block-head">
    <div class="block-title"><span class="title-marker">▌</span><h2>churn earnings</h2></div>
    <div class="block-actions">
      <span class="block-meta">[{reversed.length} churns]</span>
      {#if history.length}
        <button class="row-btn" on:click={() => download(',', 'csv', 'text/csv')}>.csv</button>
        <button class="row-btn" on:click={() => download('\t', 'xls', 'application/vnd.ms-excel')}>.xls</button>
      {/if}
    </div>
  </div>

  {#if loading && !history.length}
    <p class="loader">▓░░░░ loading churns</p>
  {:else if !history.length}
    <p class="hint">No churn earnings found.</p>
  {:else}
    <div class="table-wrap">
      <table class="table">
        <thead>
          <tr>
            <th>date</th>
            <th class="right">reward ᚱ</th>
            {#if showBondSlash}<th class="right" title="Direct bond slashes (bond_cost) deducted from bonded RUNE during this churn">slash ᚱ</th>{/if}
            {#if showOperatorFee}<th class="right" title="Operator fees paid to the wallet at this churn, separate from bond rewards and stack. Included in earnings value and APY. A dash means the payout has not been verified.">operator fee ᚱ</th>{/if}
            <th class="right">bond ±</th>
            <th class="right" title={showOperatorFee ? 'Net churn earnings (bond rewards plus operator fees minus direct bond slashes) valued at the churn date' : 'Net churn bond rewards (after direct bond slashes) valued at the churn date'}>{$currentCurrency}</th>
            <th class="right" title={showOperatorFee ? 'Annualized churn return on the displayed bond stack (compounded net bond rewards plus annualized operator fees)' : 'Annualized churn return on the displayed bond stack'}>apy</th>
            <th class="right">stack ᚱ</th>
          </tr>
        </thead>
        <tbody>
          {#each paged as churn (churn.height)}
            {@const event = isBondEvent(churn.bondChange)}
            {@const changeRune = fromBaseUnit(churn.bondChange)}
            {@const change = `${changeRune > 0 ? '+' : ''}${formatNumber(changeRune, { maximumFractionDigits: Math.abs(changeRune) < 10 ? 2 : 0 })}`}
            {@const earnedConverted = convertChurnValue(fromBaseUnit(churnEarnedRune(churn)) * churn.runePrice, churn, $currentCurrency, $exchangeRates, historicalRates)}
            <tr>
              <td class="nowrap">{churn.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</td>
              <td class="right" class:accent={churn.reward > 0}>{churn.reward > 0 ? '+' : ''}{formatNumber(fromBaseUnit(churn.reward), { maximumFractionDigits: 2 })}</td>
              {#if showBondSlash}
                <td class="right" class:slash-cell={churn.bondSlash > 0} class:nil={!(churn.bondSlash > 0)} title={churn.bondSlash == null ? 'Bond slashes not yet verified' : churn.bondSlash > 0 ? 'Direct bond slash deducted from bonded RUNE' : 'No direct bond slash'}>
                  {#if churn.bondSlash == null}—{:else if churn.bondSlash > 0}-{formatNumber(fromBaseUnit(churn.bondSlash), { maximumFractionDigits: 2 })}{:else}--{/if}
                </td>
              {/if}
              {#if showOperatorFee}
                <td class="right" class:accent={churn.operatorFee > 0} title={churn.operatorFee == null ? 'Payout not yet verified' : 'Paid to the operator wallet; excluded from reward and stack'}>{churn.operatorFee == null ? '—' : `${churn.operatorFee > 0 ? '+' : ''}${formatNumber(fromBaseUnit(churn.operatorFee), { maximumFractionDigits: 2 })}`}</td>
              {/if}
              <td class="right" class:bond-add={event && churn.bondChange > 0} class:bond-remove={event && churn.bondChange < 0} class:nil={!event}>
                {#if !event}--{:else if txMap[churn.height]?.length}<a href="https://thorchain.net/tx/{txMap[churn.height][0]}" target="_blank" rel="noopener noreferrer">{change}</a>{:else}{change}{/if}
              </td>
              <td class="right dim-cell">{earnedConverted < 0 ? '-' : ''}{getCurrencySymbol($currentCurrency)}{formatNumber(Math.abs(earnedConverted), { maximumFractionDigits: decimals })}</td>
              <td class="right" class:accent={churn.apy > 0.15}>{formatNumber(churn.apy * 100, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%</td>
              <td class="right">{formatNumber(fromBaseUnit(churn.runeStack), { maximumFractionDigits: 0 })}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>

    {#if totalPages > 1}
      <nav class="pager" aria-label="Churn pages">
        <button class="row-btn" disabled={page <= 1} on:click={() => (page -= 1)}>prev</button>
        {#each pageButtons(page, totalPages) as item}
          {#if item === '…'}<span class="pager-gap">…</span>
          {:else}<button class="row-btn" class:current={page === item} aria-current={page === item ? 'page' : undefined} on:click={() => (page = Number(item))}>{item}</button>{/if}
        {/each}
        <button class="row-btn" disabled={page >= totalPages} on:click={() => (page += 1)}>next</button>
      </nav>
    {/if}
  {/if}
</section>
