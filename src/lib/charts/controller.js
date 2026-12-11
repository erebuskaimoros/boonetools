import { utcDayIndices, utcDayWindow, utcDayZoomWindow, zoomUtcDayWindow } from './viewport.js';

export const DEFAULT_INTERACTION_CAP_MS = 60_000;

function specOptionsKey(options = {}) {
  const { hidden: _hidden, analysis: _analysis, window: _window, width: _width, ...rest } = options || {};
  try {
    return JSON.stringify(rest);
  } catch {
    return String(Date.now());
  }
}

/** Memoize option `_spec` derivation so reactive chart wrappers do not invoke
 * `buildOption()` multiple times per live tick when source rows/units are unchanged. */
export function createSpecMemoizer() {
  let lastBuild = null;
  let lastRows = null;
  let lastKey = '';
  let lastSpec = null;
  return (buildOption, rows, options = {}) => {
    const key = specOptionsKey(options);
    if (buildOption === lastBuild && rows === lastRows && key === lastKey) {
      return lastSpec;
    }
    lastBuild = buildOption;
    lastRows = rows;
    lastKey = key;
    lastSpec = buildOption(rows, { ...options, hidden: [] })._spec;
    return lastSpec;
  };
}

function scalarEntry(entry) {
  if (entry === null || entry === undefined) return null;
  const raw = typeof entry === 'object' ? entry.value : entry;
  return raw === undefined ? null : raw;
}

function extractSeriesValues(series = []) {
  return (Array.isArray(series) ? series : []).map((item) => (
    Array.isArray(item?.data) ? item.data.map(scalarEntry) : []
  ));
}

function onlyTailValuesChanged(prevSeries, nextSeries) {
  if (!Array.isArray(prevSeries) || !Array.isArray(nextSeries) || prevSeries.length !== nextSeries.length) {
    return false;
  }
  let hasNonEmpty = false;
  for (let i = 0; i < prevSeries.length; i++) {
    const prev = prevSeries[i];
    const next = nextSeries[i];
    if (prev.length !== next.length) return false;
    if (prev.length === 0) continue;
    hasNonEmpty = true;
    for (let j = 0; j < prev.length - 1; j++) {
      if (!Object.is(prev[j], next[j])) return false;
    }
  }
  return hasNonEmpty;
}

function serializeStructureKey(option, rows, state, currentWidth) {
  const seriesSig = (option.series || []).map((item) => [
    item.id ?? '',
    item.name ?? '',
    item.type ?? '',
    item.yAxisIndex ?? 0,
    item.stack ?? '',
    Array.isArray(item.data) ? item.data.length : -1,
    item.lineStyle?.type ?? '',
    Array.isArray(item.markPoint?.data) ? item.markPoint.data.map((m) => m?.coord?.[0] ?? '').join(',') : ''
  ]);
  const axisSig = (option.yAxis || []).map((axis) => [
    axis.id ?? '',
    axis.name ?? '',
    axis.position ?? '',
    axis.show !== false,
    axis.offset ?? 0,
    axis.type ?? 'value',
    Boolean(axis.scale),
    typeof axis.min === 'function' ? 'fn' : (axis.min ?? null),
    typeof axis.max === 'function' ? 'fn' : (axis.max ?? null)
  ]);
  const rowKeys = (Array.isArray(rows) ? rows : []).map((row) => (
    `${row?.day ?? ''}|${row?.endDay ?? ''}|${row?.throughDay ?? ''}|${row?.partial ? 1 : 0}`
  ));
  const xKeys = Array.isArray(option.xAxis?.data) ? option.xAxis.data : [];
  const dzSig = (option.dataZoom || []).map((zoom) => [
    zoom.id ?? '',
    zoom.startValue ?? null,
    zoom.endValue ?? null,
    zoom.minValueSpan ?? null
  ]);
  const brushSig = Boolean(option.toolbox?.show && option.toolbox?.feature?.dataZoom);
  const windowSig = state.window ? `${state.window.startDay ?? ''}:${state.window.endDay ?? ''}` : '';
  const opts = state.options || {};
  const metaSig = [
    opts.currency ?? '',
    opts.unit ?? '',
    opts.lineMetric ?? '',
    opts.bucket ?? '',
    opts.sourceGrain ?? '',
    opts.analysis?.grain ?? '',
    Array.isArray(opts.hidden) ? [...opts.hidden].sort().join(',') : '',
    Array.isArray(opts.analysis?.rolling) ? [...opts.analysis.rolling].sort().join(',') : '',
    currentWidth >= 600 ? 1 : 0,
    option.grid?.left ?? '',
    option.grid?.right ?? '',
    option.grid?.top ?? '',
    option.grid?.bottom ?? ''
  ];
  return JSON.stringify([seriesSig, axisSig, rowKeys, xKeys, dzSig, brushSig, windowSig, metaSig]);
}

function controlSignature(s) {
  const opts = s?.options || {};
  const pts = Array.isArray(s?.points) ? s.points : [];
  return JSON.stringify([
    s?.window ? [s.window.startDay ?? '', s.window.endDay ?? ''] : null,
    s?.resetWindow ? [s.resetWindow.startDay ?? '', s.resetWindow.endDay ?? ''] : null,
    opts.currency ?? '',
    opts.unit ?? '',
    opts.lineMetric ?? '',
    opts.bucket ?? '',
    opts.sourceGrain ?? '',
    opts.metric ?? '',
    opts.selectedDay ?? '',
    opts.nearNetSupply ?? '',
    opts.thorchainRewardAccounting ?? '',
    opts.selectWithZoom ?? '',
    opts.compact ?? '',
    opts.analysis?.grain ?? '',
    Array.isArray(opts.hidden) ? [...opts.hidden].sort() : [],
    Array.isArray(opts.analysis?.rolling) ? [...opts.analysis.rolling].sort() : [],
    pts.length,
    pts[0]?.day ?? '',
    pts.at(-1)?.day ?? ''
  ]);
}

function isDeferrableLiveUpdate(prev, next) {
  if (next?.immediate === true) return false;
  if (!prev?.points?.length || !next?.points?.length) return false;
  return controlSignature(prev) === controlSignature(next);
}

// Kept independent of the DOM/renderer so lifecycle and viewport behavior can
// be exercised with both a test double and the real ECharts SSR model.
export function createTimeSeriesController(chart, initial, {
  buildOption,
  width,
  onZoom = (_window) => {},
  onSelect = null,
  onHover = null,
  liveThrottleMs = 0,
  deferOnHover = true,
  interactionCapMs = DEFAULT_INTERACTION_CAP_MS,
  now = Date.now,
  setTimeout: setTimeoutFn = null,
  clearTimeout: clearTimeoutFn = null,
  window: windowOverride = undefined
}) {
  const windowRef = windowOverride !== undefined ? windowOverride : globalThis.window;
  const scheduleTimeout = setTimeoutFn || ((fn, delayMs) => {
    const handle = globalThis.setTimeout(fn, delayMs);
    handle?.unref?.();
    return handle;
  });
  const cancelTimeout = clearTimeoutFn || ((handle) => globalThis.clearTimeout(handle));

  let state = initial;
  let disposed = false;
  let zoomId;
  let minPoints = 2;
  let renderedPoints = initial.points;
  let pointerStart = null;
  let dragged = false;
  let pointerInGrid = false;
  let pointerDown = false;
  let deferredState = null;
  let deferSafetyTimer = null;
  let throttleTimer = null;
  let lastRenderAt = -Infinity;
  let currentThrottleMs = Math.max(0, Number(liveThrottleMs) || 0);
  let currentDeferOnHover = deferOnHover !== false;
  const capMs = Math.max(0, Number(interactionCapMs) || 0);
  let lastStructureKey = null;
  let lastSeriesData = null;

  const isInteracting = () => pointerDown || (currentDeferOnHover && pointerInGrid);

  function clearDeferSafetyTimer() {
    if (deferSafetyTimer !== null) {
      cancelTimeout(deferSafetyTimer);
      deferSafetyTimer = null;
    }
  }

  function clearThrottleTimer() {
    if (throttleTimer !== null) {
      cancelTimeout(throttleTimer);
      throttleTimer = null;
    }
  }

  function armDeferSafetyTimer() {
    if (deferSafetyTimer !== null || capMs <= 0 || disposed) return;
    deferSafetyTimer = scheduleTimeout(() => {
      deferSafetyTimer = null;
      if (disposed || !deferredState) return;
      flushDeferred({ force: true });
    }, capMs);
  }

  function isPointInGrid(event) {
    if (!event || typeof chart.containPixel !== 'function') return false;
    const x = event.offsetX;
    const y = event.offsetY;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    try {
      return Boolean(chart.containPixel({ gridIndex: 0 }, [x, y]));
    } catch {
      return false;
    }
  }

  function render() {
    if (disposed) return;
    const currentWidth = width();
    const { _spec, _rows, ...option } = buildOption(state.points, { ...state.options, window: state.window, width: currentWidth });
    const nextRows = _rows || state.points;
    renderedPoints = nextRows;
    zoomId = option.dataZoom?.[0]?.id;
    minPoints = (option.dataZoom?.[0]?.minValueSpan ?? 1) + 1;

    const nextStructureKey = serializeStructureKey(option, nextRows, state, currentWidth);
    const nextSeriesData = extractSeriesValues(option.series);
    const canTailMerge = lastStructureKey !== null
      && nextStructureKey === lastStructureKey
      && onlyTailValuesChanged(lastSeriesData, nextSeriesData);

    if (canTailMerge) {
      const { dataZoom: _skipZoom, ...tailOption } = option;
      chart.setOption(tailOption, { replaceMerge: ['series', 'yAxis'], silent: true });
    } else {
      chart.setOption(option, { replaceMerge: ['series', 'yAxis', 'dataZoom'], silent: true });
    }

    lastStructureKey = nextStructureKey;
    lastSeriesData = nextSeriesData;
    lastRenderAt = now();
  }

  function flushDeferred({ force = false } = {}) {
    if (disposed || !deferredState) return;
    if (!force && isInteracting()) {
      armDeferSafetyTimer();
      return;
    }
    const elapsed = now() - lastRenderAt;
    if (!force && currentThrottleMs > 0 && elapsed < currentThrottleMs) {
      if (throttleTimer === null) {
        throttleTimer = scheduleTimeout(() => {
          throttleTimer = null;
          flushDeferred({ force: false });
        }, Math.max(0, currentThrottleMs - elapsed));
      }
      return;
    }
    clearDeferSafetyTimer();
    clearThrottleTimer();
    state = deferredState;
    deferredState = null;
    render();
  }

  function handlePointerDown(event) {
    if (disposed) return;
    pointerStart = [event?.offsetX, event?.offsetY];
    dragged = false;
    pointerDown = true;
  }

  function handlePointerMove(event) {
    if (disposed) return;
    if (pointerStart && Number.isFinite(event?.offsetX) && Number.isFinite(event?.offsetY)
      && Math.hypot(event.offsetX - pointerStart[0], event.offsetY - pointerStart[1]) > 5) {
      dragged = true;
    }
    const nextInGrid = isPointInGrid(event);
    const wasInteracting = isInteracting();
    pointerInGrid = nextInGrid;
    if (wasInteracting && !isInteracting()) {
      clearDeferSafetyTimer();
      flushDeferred({ force: false });
    }
    if (onHover) onHover(pointDay(event));
  }

  function handlePointerUp(event) {
    if (disposed) return;
    pointerDown = false;
    pointerInGrid = isPointInGrid(event);
    if (!isInteracting()) {
      clearDeferSafetyTimer();
      flushDeferred({ force: false });
    }
  }

  function handleGlobalOut() {
    if (disposed) return;
    pointerInGrid = false;
    if (onHover) onHover(null);
    if (!pointerDown) {
      clearDeferSafetyTimer();
      flushDeferred({ force: false });
    }
  }

  function handleWindowRelease() {
    if (disposed) return;
    if (!pointerDown) return;
    pointerDown = false;
    if (!pointerInGrid) {
      clearDeferSafetyTimer();
      flushDeferred({ force: false });
    }
  }

  function handleWindowBlur() {
    if (disposed) return;
    const wasInteracting = isInteracting();
    pointerDown = false;
    pointerInGrid = false;
    if (wasInteracting) {
      clearDeferSafetyTimer();
      flushDeferred({ force: false });
    }
  }

  function setWindow(window) {
    if (disposed || !zoomId) return;
    clearDeferSafetyTimer();
    clearThrottleTimer();
    if (deferredState) {
      state = { ...deferredState, window };
      deferredState = null;
    } else {
      state = { ...state, window };
    }
    render();
    onZoom(window);
  }

  function handleZoom() {
    if (disposed || !zoomId) return;
    const zoom = chart.getOption().dataZoom?.find((item) => item.id === zoomId);
    const window = utcDayZoomWindow(renderedPoints, zoom);
    const last = window && renderedPoints.find(point => point.day === window.endDay);
    setWindow(window && last?.endDay ? { ...window, endDay: last.endDay } : window);
  }
  const resetZoom = () => setWindow(state.resetWindow ?? null);
  function pointDay(event) {
    const pixel = [event.offsetX, event.offsetY];
    if (!chart.containPixel({ gridIndex: 0 }, pixel)) return null;
    const index = Math.round(chart.convertFromPixel({ xAxisIndex: 0 }, pixel[0]));
    return renderedPoints[index]?.throughDay || renderedPoints[index]?.day || null;
  }
  // Selection includes blank/missing bars. Zoomable features explicitly opt in
  // and suppress selection after a drag; keyboard details stay feature-owned.
  function selectPoint(event) {
    if (disposed || !onSelect || dragged || (zoomId && !state.options?.selectWithZoom)) return;
    const day = pointDay(event);
    if (day) onSelect(day);
  }

  function detachListeners() {
    chart.off('datazoom', handleZoom);
    const zr = chart.getZr?.();
    zr?.off('dblclick', resetZoom);
    zr?.off('mousedown', handlePointerDown);
    zr?.off('mousemove', handlePointerMove);
    zr?.off('mouseup', handlePointerUp);
    zr?.off('globalout', handleGlobalOut);
    if (onSelect) zr?.off('click', selectPoint);
    windowRef?.removeEventListener?.('pointerup', handleWindowRelease);
    windowRef?.removeEventListener?.('mouseup', handleWindowRelease);
    windowRef?.removeEventListener?.('touchcancel', handleWindowRelease);
    windowRef?.removeEventListener?.('blur', handleWindowBlur);
  }

  chart.on('datazoom', handleZoom);
  const zr = chart.getZr?.();
  zr?.on('dblclick', resetZoom);
  zr?.on('mousedown', handlePointerDown);
  zr?.on('mousemove', handlePointerMove);
  zr?.on('mouseup', handlePointerUp);
  zr?.on('globalout', handleGlobalOut);
  if (onSelect) zr?.on('click', selectPoint);
  windowRef?.addEventListener?.('pointerup', handleWindowRelease);
  windowRef?.addEventListener?.('mouseup', handleWindowRelease);
  windowRef?.addEventListener?.('touchcancel', handleWindowRelease);
  windowRef?.addEventListener?.('blur', handleWindowBlur);

  try {
    render();
    if (zoomId) chart.dispatchAction({ type: 'takeGlobalCursor', key: 'dataZoomSelect', dataZoomSelectActive: true }, { silent: true });
  } catch (error) {
    detachListeners();
    clearDeferSafetyTimer();
    clearThrottleTimer();
    chart.dispose();
    throw error;
  }

  return {
    update(next) {
      if (disposed) return;
      if (next?.liveThrottleMs !== undefined) {
        currentThrottleMs = Math.max(0, Number(next.liveThrottleMs) || 0);
      }
      if (next?.deferOnHover !== undefined) {
        currentDeferOnHover = next.deferOnHover !== false;
      }
      const base = deferredState || state;
      let nextState = { ...next, window: next.window === undefined ? base.window : next.window };
      // A rolling source may eventually retire a selected boundary. Report the
      // clamped dates so the HTML range/summary cannot disagree with the plot.
      let clamped = false;
      if (nextState.window && nextState.points.length) {
        const { start, end } = utcDayIndices(nextState.points, nextState.window);
        const window = utcDayWindow(nextState.points, start, end);
        clamped = window?.startDay !== nextState.window.startDay || window?.endDay !== nextState.window.endDay;
        if (clamped) nextState = { ...nextState, window };
      }
      const deferrable = !clamped && isDeferrableLiveUpdate(state, nextState);
      if (deferrable) {
        if (isInteracting()) {
          deferredState = nextState;
          armDeferSafetyTimer();
          return;
        }
        const elapsed = now() - lastRenderAt;
        if (currentThrottleMs > 0 && elapsed < currentThrottleMs) {
          deferredState = nextState;
          if (throttleTimer === null) {
            throttleTimer = scheduleTimeout(() => {
              throttleTimer = null;
              flushDeferred({ force: false });
            }, Math.max(0, currentThrottleMs - elapsed));
          }
          return;
        }
      }
      clearDeferSafetyTimer();
      clearThrottleTimer();
      deferredState = null;
      state = nextState;
      render();
      if (clamped && !disposed) onZoom(state.window);
    },
    resetZoom,
    zoomBy(factor) { setWindow(zoomUtcDayWindow(state.points, state.window, factor, minPoints)); },
    resize() {
      if (disposed) return;
      clearDeferSafetyTimer();
      clearThrottleTimer();
      if (deferredState) {
        state = deferredState;
        deferredState = null;
      }
      chart.resize();
      render();
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      pointerInGrid = false;
      pointerDown = false;
      deferredState = null;
      clearDeferSafetyTimer();
      clearThrottleTimer();
      detachListeners();
      chart.dispose();
    }
  };
}
