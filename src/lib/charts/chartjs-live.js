/**
 * Chart.js live-update pilot (Phase 5 / Astra M4).
 *
 * Updates an existing Chart.js instance in-place without destroying/recreating
 * on live data refreshes while preserving:
 * - Stable ID-keyed dataset matching & visibility (fallback to label, never bare index)
 * - Explicit user-set zoom/pan bounds in a single update('none') pass (no zoomScale double repaint)
 * - Automatic scale bounds / auto-follow whenever the user has not zoomed
 * - Identity-remapped active tooltip elements + pointer/touch/blur interaction defer gate
 * - Mutable stateRef so tooltip/click/plugin callbacks never read stale closures
 * - Clean structural fallback recreation whenever structuralKey/canvas/type/scales change
 */

const MANAGED_DATASET_META_KEY = '__chartjsLiveManaged';

function normalizeId(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

/**
 * Resolve a dataset's stable identity: explicit `id`, falling back to `label`.
 * Never falls back to bare positional array index (M4).
 */
export function resolveDatasetId(dataset) {
  if (!dataset || typeof dataset !== 'object') return null;
  return normalizeId(dataset.id) ?? normalizeId(dataset.label);
}

function isExternalOverlayDataset(dataset) {
  return Boolean(dataset && typeof dataset === 'object' && dataset._dailyMean === true);
}

function pointIdentityAt(pointIds, labels, index) {
  if (!Number.isInteger(index) || index < 0) return null;
  if (Array.isArray(pointIds) && index < pointIds.length) {
    const id = normalizeId(pointIds[index]);
    if (id !== null) return id;
  }
  if (Array.isArray(labels) && index < labels.length) {
    const label = normalizeId(labels[index]);
    if (label !== null) return label;
  }
  return null;
}

function buildPointIndexMap(pointIds, labels) {
  const length = Math.max(
    Array.isArray(pointIds) ? pointIds.length : 0,
    Array.isArray(labels) ? labels.length : 0
  );
  const byId = new Map();
  for (let i = 0; i < length; i += 1) {
    const id = pointIdentityAt(pointIds, labels, i);
    if (id !== null && !byId.has(id)) {
      byId.set(id, i);
    }
  }
  return byId;
}

function computeScaleSignature(scales) {
  if (!scales || typeof scales !== 'object') return '';
  return Object.keys(scales)
    .sort()
    .map((key) => {
      const cfg = scales[key] || {};
      return `${key}:${cfg.type || 'auto'}:${cfg.position || ''}:${cfg.axis || ''}:${Boolean(cfg.stacked)}`;
    })
    .join('|');
}

function readDatasetVisibility(chart, index, dataset) {
  if (typeof chart?.isDatasetVisible === 'function') {
    return Boolean(chart.isDatasetVisible(index));
  }
  const meta = chart?.getDatasetMeta?.(index);
  if (meta && typeof meta.hidden === 'boolean') {
    return !meta.hidden;
  }
  return dataset?.hidden !== true;
}

function writeDatasetVisibility(chart, index, visible, dataset) {
  const isVisible = Boolean(visible);
  if (typeof chart?.setDatasetVisibility === 'function') {
    chart.setDatasetVisibility(index, isVisible);
  }
  const meta = chart?.getDatasetMeta?.(index);
  if (meta && typeof meta === 'object') {
    meta.hidden = isVisible ? null : true;
  }
  if (dataset && typeof dataset === 'object') {
    if (isVisible) {
      if (dataset.hidden === true) dataset.hidden = false;
    } else {
      dataset.hidden = true;
    }
  }
}

function captureActiveTooltipIdentities(chart, previousPointIds) {
  const tooltip = chart?.tooltip;
  const active = typeof tooltip?.getActiveElements === 'function'
    ? tooltip.getActiveElements()
    : (typeof chart?.getActiveElements === 'function' ? chart.getActiveElements() : []);
  if (!Array.isArray(active) || active.length === 0) {
    return { items: [], caret: null };
  }

  const datasets = Array.isArray(chart?.data?.datasets) ? chart.data.datasets : [];
  const labels = Array.isArray(chart?.data?.labels) ? chart.data.labels : [];
  const items = [];

  for (const element of active) {
    const datasetIndex = element?.datasetIndex;
    const index = element?.index;
    if (!Number.isInteger(datasetIndex) || !Number.isInteger(index)) continue;
    const dataset = datasets[datasetIndex];
    const datasetId = resolveDatasetId(dataset);
    const pointId = pointIdentityAt(previousPointIds, labels, index);
    if (datasetId === null || pointId === null) continue;
    items.push({ datasetId, pointId });
  }

  const caret = Number.isFinite(tooltip?.caretX) && Number.isFinite(tooltip?.caretY)
    ? { x: tooltip.caretX, y: tooltip.caretY }
    : undefined;

  return { items, caret };
}

/**
 * Remap active tooltip element identities (`{ datasetId, pointId }`) into
 * `{ datasetIndex, index }` coordinates for the updated chart data.
 */
export function remapTooltipElements(capturedItems, nextDatasets, nextLabels, nextPointIds) {
  if (!Array.isArray(capturedItems) || capturedItems.length === 0) return [];
  const datasetIndexById = new Map();
  (Array.isArray(nextDatasets) ? nextDatasets : []).forEach((dataset, index) => {
    const id = resolveDatasetId(dataset);
    if (id !== null && !datasetIndexById.has(id)) {
      datasetIndexById.set(id, index);
    }
  });
  const pointIndexById = buildPointIndexMap(nextPointIds, nextLabels);

  const remapped = [];
  for (const item of capturedItems) {
    const datasetIndex = datasetIndexById.get(item.datasetId);
    const index = pointIndexById.get(item.pointId);
    if (datasetIndex === undefined || index === undefined) continue;
    remapped.push({ datasetIndex, index });
  }
  return remapped;
}

function resolveTrackedZoomScaleIds(chart, trackedScaleIds = null) {
  if (Array.isArray(trackedScaleIds) && trackedScaleIds.length) return trackedScaleIds;
  const scales = chart?.scales || {};
  const scaleIds = Object.keys(scales);
  const zoomPlugin = chart?.options?.plugins?.zoom;
  const mode = String(zoomPlugin?.zoom?.mode || zoomPlugin?.pan?.mode || '').toLowerCase();
  if (mode === 'x') {
    return scaleIds.filter((id) => id === 'x' || scales[id]?.axis === 'x' || scales[id]?.isHorizontal?.());
  }
  if (mode === 'y') {
    return scaleIds.filter((id) => id === 'y' || scales[id]?.axis === 'y' || scales[id]?.isHorizontal?.() === false);
  }
  return scaleIds;
}

function captureZoomBoundsForChart(chart, pointIds, baseScaleBounds = {}, trackedScaleIds = null) {
  const scales = chart?.scales;
  if (!scales || typeof scales !== 'object') return null;
  const labels = Array.isArray(chart?.data?.labels) ? chart.data.labels : [];
  const scaleIds = resolveTrackedZoomScaleIds(chart, trackedScaleIds);
  const captured = {};

  const recordScale = (scaleId, scale, min, max) => {
    const isCategory = scale.type === 'category'
      || (scaleId === 'x' && Array.isArray(labels) && labels.length > 0 && !['linear', 'time', 'timeseries', 'logarithmic'].includes(scale.type));
    const minIndex = isCategory && min !== null ? Math.round(min) : null;
    const maxIndex = isCategory && max !== null ? Math.round(max) : null;

    captured[scaleId] = {
      scaleId,
      type: scale.type || (isCategory ? 'category' : 'linear'),
      min,
      max,
      minId: isCategory ? pointIdentityAt(pointIds, labels, minIndex) : null,
      maxId: isCategory ? pointIdentityAt(pointIds, labels, maxIndex) : null
    };
  };

  // Pass 1: capture only scales whose explicit options.min/max differ from base config
  // (chartjs-plugin-zoom writes zoomed ranges to scale.options.min/max, leaving unzoomed axes untouched).
  for (const scaleId of scaleIds) {
    const scale = scales[scaleId];
    if (!scale) continue;
    const base = baseScaleBounds?.[scaleId] || { min: undefined, max: undefined };
    const optMin = scale.options?.min ?? chart.options?.scales?.[scaleId]?.min;
    const optMax = scale.options?.max ?? chart.options?.scales?.[scaleId]?.max;
    const minChanged = optMin !== undefined && optMin !== base.min && Number.isFinite(Number(optMin));
    const maxChanged = optMax !== undefined && optMax !== base.max && Number.isFinite(Number(optMax));
    if (!minChanged && !maxChanged) continue;
    recordScale(
      scaleId,
      scale,
      minChanged ? Number(optMin) : (Number.isFinite(Number(scale.min)) ? Number(scale.min) : null),
      maxChanged ? Number(optMax) : (Number.isFinite(Number(scale.max)) ? Number(scale.max) : null)
    );
  }

  // Pass 2: fallback for lightweight stubs that update scale.min/scale.max directly.
  if (Object.keys(captured).length === 0) {
    for (const scaleId of scaleIds) {
      const scale = scales[scaleId];
      if (!scale) continue;
      const min = Number.isFinite(Number(scale.min)) ? Number(scale.min) : null;
      const max = Number.isFinite(Number(scale.max)) ? Number(scale.max) : null;
      if (min === null && max === null) continue;
      recordScale(scaleId, scale, min, max);
    }
  }

  return Object.keys(captured).length > 0 ? captured : null;
}

function resolveScaleZoomRange(bound, nextLabels, nextPointIds) {
  if (!bound || typeof bound !== 'object') return null;
  const isCategory = bound.type === 'category';
  if (!isCategory) {
    return { min: bound.min, max: bound.max };
  }

  const count = Math.max(
    Array.isArray(nextPointIds) ? nextPointIds.length : 0,
    Array.isArray(nextLabels) ? nextLabels.length : 0
  );
  if (count === 0) return { min: undefined, max: undefined };

  const pointIndexById = buildPointIndexMap(nextPointIds, nextLabels);
  const mappedMin = bound.minId !== null && pointIndexById.has(bound.minId)
    ? pointIndexById.get(bound.minId)
    : null;
  const mappedMax = bound.maxId !== null && pointIndexById.has(bound.maxId)
    ? pointIndexById.get(bound.maxId)
    : null;

  let min = mappedMin !== null ? mappedMin : bound.min;
  let max = mappedMax !== null ? mappedMax : bound.max;

  if (Number.isFinite(min)) min = Math.max(0, Math.min(count - 1, min));
  if (Number.isFinite(max)) max = Math.max(0, Math.min(count - 1, max));
  if (Number.isFinite(min) && Number.isFinite(max) && min > max) {
    return { min: 0, max: count - 1 };
  }
  return { min, max };
}

function applyScaleBoundsInPlace(chart, userZoom, baseScaleBounds, nextLabels, nextPointIds) {
  const scalesConfig = chart?.options?.scales;
  const liveScales = chart?.scales || {};
  const scaleIds = new Set([
    ...Object.keys(scalesConfig || {}),
    ...Object.keys(liveScales),
    ...Object.keys(userZoom || {})
  ]);

  const appliedRanges = {};

  for (const scaleId of scaleIds) {
    const bound = userZoom?.[scaleId] || null;
    const baseBound = baseScaleBounds?.[scaleId] || { min: undefined, max: undefined };
    const nextRange = bound
      ? resolveScaleZoomRange(bound, nextLabels, nextPointIds)
      : baseBound;

    if (scalesConfig?.[scaleId]) {
      if (nextRange.min === undefined) delete scalesConfig[scaleId].min;
      else scalesConfig[scaleId].min = nextRange.min;
      if (nextRange.max === undefined) delete scalesConfig[scaleId].max;
      else scalesConfig[scaleId].max = nextRange.max;
    }

    if (liveScales[scaleId]?.options && liveScales[scaleId].options !== scalesConfig?.[scaleId]) {
      if (nextRange.min === undefined) delete liveScales[scaleId].options.min;
      else liveScales[scaleId].options.min = nextRange.min;
      if (nextRange.max === undefined) delete liveScales[scaleId].options.max;
      else liveScales[scaleId].options.max = nextRange.max;
    }

    if (bound) {
      appliedRanges[scaleId] = nextRange;
    }
  }

  return appliedRanges;
}

function mutateDatasetInPlace(target, incoming) {
  // Remove keys that disappeared on the incoming dataset (except managed/hidden metadata).
  for (const key of Object.keys(target)) {
    if (key === MANAGED_DATASET_META_KEY || key === 'hidden') continue;
    if (!(key in incoming)) {
      delete target[key];
    }
  }
  for (const [key, value] of Object.entries(incoming)) {
    if (key === 'hidden') continue;
    target[key] = value;
  }
  return target;
}

function snapshotBaseScaleBounds(scales) {
  const base = {};
  for (const [scaleId, cfg] of Object.entries(scales || {})) {
    base[scaleId] = {
      min: cfg?.min,
      max: cfg?.max
    };
  }
  return base;
}

/**
 * Synchronize an existing Chart.js instance in-place in ONE update('none') pass.
 *
 * - Matches datasets by stable `id` (fallback to `label`, never bare index)
 * - Preserves legend visibility per dataset identity across reorders/additions/removals
 * - Mutates matched dataset objects in-place (compatible with LegacyChartTools WeakMap)
 * - Preserves externally appended `_dailyMean` overlays unless disabled
 * - Mutates scale min/max directly when `userZoom` is set (never calling zoomScale + update)
 * - Leaves scale bounds unset/base when unzoomed so auto-follow stays intact
 * - Remaps active tooltip elements by `{ datasetId, pointId }` identity
 */
export function syncChartJsLive(chart, update = {}) {
  if (!chart || !chart.data) {
    return { updated: false, appliedZoom: {}, remappedTooltipCount: 0 };
  }

  const nextLabels = Array.isArray(update.labels)
    ? update.labels.slice()
    : (Array.isArray(chart.data.labels) ? chart.data.labels.slice() : []);
  const nextPointIds = Array.isArray(update.pointIds)
    ? update.pointIds.slice()
    : nextLabels.slice();
  const previousPointIds = Array.isArray(update.previousPointIds)
    ? update.previousPointIds
    : (Array.isArray(chart.data.labels) ? chart.data.labels : []);
  const incomingDatasets = Array.isArray(update.datasets) ? update.datasets : [];
  const preserveExternalDatasets = update.preserveExternalDatasets !== false;
  const userZoom = update.userZoom && typeof update.userZoom === 'object' ? update.userZoom : null;
  const baseScaleBounds = update.baseScaleBounds || {};
  const mode = update.mode === undefined ? 'none' : update.mode;

  // 1. Capture active tooltip identities before mutating data.
  const capturedTooltip = captureActiveTooltipIdentities(chart, previousPointIds);

  // 2. Capture existing dataset objects + visibility keyed by stable ID/label.
  const currentDatasets = Array.isArray(chart.data.datasets) ? chart.data.datasets : [];
  const existingById = new Map();
  const visibilityById = new Map();
  const externalDatasets = [];
  const externalVisibility = [];

  currentDatasets.forEach((dataset, index) => {
    if (preserveExternalDatasets && isExternalOverlayDataset(dataset)) {
      externalDatasets.push(dataset);
      externalVisibility.push(readDatasetVisibility(chart, index, dataset));
      return;
    }
    const id = resolveDatasetId(dataset);
    if (id !== null && !existingById.has(id)) {
      existingById.set(id, dataset);
      visibilityById.set(id, readDatasetVisibility(chart, index, dataset));
    }
  });

  // 3. Reconcile incoming datasets by stable ID, mutating matched objects in-place.
  const resolvedDatasets = [];
  const resolvedVisibility = [];

  for (const incoming of incomingDatasets) {
    const id = resolveDatasetId(incoming);
    const existing = id !== null ? existingById.get(id) : null;
    const datasetObj = existing
      ? mutateDatasetInPlace(existing, incoming)
      : { ...incoming };

    const visible = id !== null && visibilityById.has(id)
      ? visibilityById.get(id)
      : incoming?.hidden !== true;

    resolvedDatasets.push(datasetObj);
    resolvedVisibility.push(visible);
  }

  for (let i = 0; i < externalDatasets.length; i += 1) {
    resolvedDatasets.push(externalDatasets[i]);
    resolvedVisibility.push(externalVisibility[i]);
  }

  // 4. Commit mutable stateRef right before data mutation so callbacks stay consistent.
  const stateRefTarget = update.stateRef;
  if (stateRefTarget && typeof stateRefTarget === 'object' && Object.prototype.hasOwnProperty.call(update, 'state')) {
    stateRefTarget.current = update.state;
  }

  // 5. Mutate labels, datasets, and per-index visibility.
  chart.data.labels = nextLabels;
  chart.data.datasets = resolvedDatasets;

  for (let i = 0; i < resolvedDatasets.length; i += 1) {
    writeDatasetVisibility(chart, i, resolvedVisibility[i], resolvedDatasets[i]);
  }

  // 6. Apply user-set zoom bounds directly onto scale options (ONE pass, no zoomScale!).
  const appliedZoom = applyScaleBoundsInPlace(
    chart,
    userZoom,
    baseScaleBounds,
    nextLabels,
    nextPointIds
  );

  // 7. Remap active tooltip elements by identity so hover never jumps to the wrong bar/series.
  let remappedTooltipCount = 0;
  if (capturedTooltip.items.length > 0) {
    const remapped = remapTooltipElements(
      capturedTooltip.items,
      resolvedDatasets,
      nextLabels,
      nextPointIds
    );
    remappedTooltipCount = remapped.length;
    chart.tooltip?.setActiveElements?.(remapped, capturedTooltip.caret);
    chart.setActiveElements?.(remapped);
  }

  // 8. Single repaint pass.
  chart.update(mode);

  return {
    updated: true,
    appliedZoom,
    remappedTooltipCount
  };
}

/**
 * Stateful live Chart.js pilot controller.
 */
export function createChartJsLiveAdapter(options = {}) {
  const ChartCtor = options.ChartCtor;
  const windowRef = options.windowRef !== undefined ? options.windowRef : globalThis.window;
  const deferOnHover = options.deferOnHover !== false;
  const onZoomStateChange = typeof options.onZoomStateChange === 'function'
    ? options.onZoomStateChange
    : null;

  const stateRef = { current: options.initialState ?? null };

  let chart = null;
  let boundCanvas = null;
  let structuralKey = null;
  let chartType = null;
  let scaleSignature = '';
  let baseScaleBounds = {};
  let currentPointIds = [];
  let userZoom = null;
  let resetInProgress = false;

  let pointerInside = false;
  let pointerDown = false;
  let pendingSpec = null;
  let destroyed = false;

  let detachListeners = null;

  function isInteracting() {
    return pointerDown || (deferOnHover && pointerInside);
  }

  function flushPendingIfReady() {
    if (destroyed || !pendingSpec || isInteracting()) return null;
    const spec = pendingSpec;
    pendingSpec = null;
    return applySpec(spec, { fromFlush: true });
  }

  function bindInteractionListeners(canvas) {
    if (boundCanvas === canvas) return;
    detachListeners?.();
    detachListeners = null;
    boundCanvas = canvas || null;
    pointerInside = false;
    pointerDown = false;

    if (!canvas || typeof canvas.addEventListener !== 'function') return;

    const onPointerEnter = () => {
      if (destroyed) return;
      pointerInside = true;
    };
    const onPointerLeave = () => {
      if (destroyed) return;
      pointerInside = false;
      if (!pointerDown) flushPendingIfReady();
    };
    const onPointerDown = () => {
      if (destroyed) return;
      pointerDown = true;
    };
    const onCanvasCancel = () => {
      if (destroyed) return;
      pointerDown = false;
      pointerInside = false;
      flushPendingIfReady();
    };
    const onWindowPointerUp = () => {
      if (destroyed || !pointerDown) return;
      pointerDown = false;
      if (!isInteracting()) flushPendingIfReady();
    };
    const onWindowCancel = () => {
      if (destroyed) return;
      if (!pointerDown && !pointerInside) return;
      pointerDown = false;
      pointerInside = false;
      flushPendingIfReady();
    };
    const onWindowBlur = () => {
      if (destroyed) return;
      pointerDown = false;
      pointerInside = false;
      flushPendingIfReady();
    };

    canvas.addEventListener('pointerenter', onPointerEnter);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointercancel', onCanvasCancel);
    canvas.addEventListener('touchcancel', onCanvasCancel);

    windowRef?.addEventListener?.('pointerup', onWindowPointerUp);
    windowRef?.addEventListener?.('pointercancel', onWindowCancel);
    windowRef?.addEventListener?.('touchcancel', onWindowCancel);
    windowRef?.addEventListener?.('blur', onWindowBlur);

    detachListeners = () => {
      canvas.removeEventListener('pointerenter', onPointerEnter);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointercancel', onCanvasCancel);
      canvas.removeEventListener('touchcancel', onCanvasCancel);

      windowRef?.removeEventListener?.('pointerup', onWindowPointerUp);
      windowRef?.removeEventListener?.('pointercancel', onWindowCancel);
      windowRef?.removeEventListener?.('touchcancel', onWindowCancel);
      windowRef?.removeEventListener?.('blur', onWindowBlur);
    };
  }

  function wrapZoomCallbacks(config) {
    const zoomPluginConfig = config?.options?.plugins?.zoom;
    if (!zoomPluginConfig || typeof zoomPluginConfig !== 'object') return;

    const handleComplete = (existingFn) => (context) => {
      const targetChart = context?.chart || chart;
      const zoomedByPlugin = typeof targetChart?.isZoomedOrPanned === 'function'
        ? targetChart.isZoomedOrPanned()
        : true;
      if (resetInProgress || !zoomedByPlugin) {
        userZoom = null;
        onZoomStateChange?.({ zoomed: false, bounds: null, chart: targetChart });
      } else {
        userZoom = captureZoomBoundsForChart(targetChart, currentPointIds, baseScaleBounds);
        onZoomStateChange?.({ zoomed: Boolean(userZoom), bounds: userZoom, chart: targetChart });
      }
      if (typeof existingFn === 'function') {
        existingFn(context);
      }
    };

    if (zoomPluginConfig.zoom && typeof zoomPluginConfig.zoom === 'object') {
      const originalOnZoomComplete = zoomPluginConfig.zoom.onZoomComplete;
      zoomPluginConfig.zoom = {
        ...zoomPluginConfig.zoom,
        onZoomComplete: handleComplete(originalOnZoomComplete)
      };
    }

    if (zoomPluginConfig.pan && typeof zoomPluginConfig.pan === 'object') {
      const originalOnPanComplete = zoomPluginConfig.pan.onPanComplete;
      zoomPluginConfig.pan = {
        ...zoomPluginConfig.pan,
        onPanComplete: handleComplete(originalOnPanComplete)
      };
    }
  }

  function destroyChartInstance() {
    if (chart) {
      try {
        chart.destroy?.();
      } catch {
        // Ignore teardown errors on partially-constructed instances.
      }
      chart = null;
    }
    structuralKey = null;
    chartType = null;
    scaleSignature = '';
    baseScaleBounds = {};
    currentPointIds = [];
    userZoom = null;
    resetInProgress = false;
  }

  function hasRemovedSeries(existingDatasets, incomingDatasets) {
    const incomingIds = new Set(
      (Array.isArray(incomingDatasets) ? incomingDatasets : [])
        .map(resolveDatasetId)
        .filter((id) => id !== null)
    );
    for (const dataset of Array.isArray(existingDatasets) ? existingDatasets : []) {
      if (isExternalOverlayDataset(dataset)) continue;
      const id = resolveDatasetId(dataset);
      if (id !== null && !incomingIds.has(id)) return true;
    }
    return false;
  }

  function shouldRecreate(spec, config) {
    if (!chart) return true;
    if (spec.canvas !== boundCanvas) return true;
    if (spec.structuralKey !== structuralKey) return true;
    if ((config?.type || null) !== chartType) return true;
    if (computeScaleSignature(config?.options?.scales) !== scaleSignature) return true;
    if (
      spec.recreateOnRemovedSeries === true
      && hasRemovedSeries(chart.data?.datasets, config?.data?.datasets)
    ) {
      return true;
    }
    return false;
  }

  function resolveConfig(spec) {
    const raw = typeof spec.buildConfig === 'function'
      ? spec.buildConfig(stateRef)
      : (typeof spec.config === 'function' ? spec.config(stateRef) : spec.config);
    if (!raw || typeof raw !== 'object') return null;
    return {
      ...raw,
      options: raw.options ? {
        ...raw.options,
        plugins: raw.options.plugins ? {
          ...raw.options.plugins,
          ...(raw.options.plugins.zoom ? { zoom: { ...raw.options.plugins.zoom } } : {})
        } : undefined
      } : undefined
    };
  }

  function applySpec(spec, { fromFlush = false } = {}) {
    if (destroyed) return { action: 'destroyed', chart: null };

    if (!spec?.canvas) {
      pendingSpec = null;
      destroyChartInstance();
      bindInteractionListeners(null);
      if (spec && Object.prototype.hasOwnProperty.call(spec, 'state')) stateRef.current = spec.state;
      return { action: 'cleared', chart: null };
    }

    const config = resolveConfig(spec);
    if (!config) {
      pendingSpec = null;
      destroyChartInstance();
      bindInteractionListeners(null);
      return { action: 'cleared', chart: null };
    }

    const needsRecreate = shouldRecreate(spec, config);

    // Defer in-place live data updates while user is actively hovering/dragging.
    // Structural changes (tab/asset/timeframe/bucket switches) and explicit force updates apply immediately.
    if (!needsRecreate && !fromFlush && !spec.force && isInteracting()) {
      pendingSpec = spec;
      return { action: 'deferred', chart };
    }

    pendingSpec = null;
    const nextLabels = Array.isArray(config.data?.labels) ? config.data.labels.slice() : [];
    const nextPointIds = Array.isArray(spec.pointIds) ? spec.pointIds.slice() : nextLabels.slice();

    if (needsRecreate) {
      const Ctor = spec.ChartCtor || ChartCtor;
      if (typeof Ctor !== 'function') {
        throw new Error('ChartJsLiveAdapter requires a Chart constructor');
      }
      destroyChartInstance();
      bindInteractionListeners(spec.canvas);
      if (Object.prototype.hasOwnProperty.call(spec, 'state')) stateRef.current = spec.state;

      baseScaleBounds = snapshotBaseScaleBounds(config.options?.scales);
      wrapZoomCallbacks(config);

      chart = new Ctor(spec.canvas, config);
      structuralKey = spec.structuralKey;
      chartType = config.type || null;
      scaleSignature = computeScaleSignature(config.options?.scales);
      currentPointIds = nextPointIds;
      userZoom = null;
      onZoomStateChange?.({ zoomed: false, bounds: null, chart });
      return { action: 'created', chart };
    }

    const syncResult = syncChartJsLive(chart, {
      labels: nextLabels,
      datasets: config.data?.datasets || [],
      pointIds: nextPointIds,
      previousPointIds: currentPointIds,
      userZoom,
      baseScaleBounds,
      preserveExternalDatasets: spec.preserveExternalDatasets !== false,
      mode: spec.updateMode ?? 'none',
      stateRef,
      ...(Object.prototype.hasOwnProperty.call(spec, 'state') ? { state: spec.state } : {})
    });

    currentPointIds = nextPointIds;

    if (userZoom) {
      for (const [scaleId, range] of Object.entries(syncResult.appliedZoom || {})) {
        if (userZoom[scaleId] && range) {
          userZoom[scaleId] = {
            ...userZoom[scaleId],
            min: range.min,
            max: range.max
          };
        }
      }
      onZoomStateChange?.({ zoomed: true, bounds: userZoom, chart });
    }

    return {
      action: 'updated',
      chart,
      appliedZoom: syncResult.appliedZoom,
      remappedTooltipCount: syncResult.remappedTooltipCount
    };
  }

  return {
    stateRef,
    sync(spec) {
      return applySpec(spec);
    },
    flush() {
      return flushPendingIfReady();
    },
    getChart() {
      return chart;
    },
    getUserZoom() {
      return userZoom ? { ...userZoom } : null;
    },
    isZoomed() {
      return Boolean(userZoom);
    },
    isInteracting() {
      return isInteracting();
    },
    hasPendingUpdate() {
      return pendingSpec !== null;
    },
    markUserZoom(bounds) {
      if (!bounds || typeof bounds !== 'object') {
        userZoom = null;
        onZoomStateChange?.({ zoomed: false, bounds: null, chart });
        return;
      }
      // Accept either `{ scaleId: { min, max, ... } }` or shorthand `{ x: { min, max } }`.
      const labels = Array.isArray(chart?.data?.labels) ? chart.data.labels : [];
      const normalized = {};
      for (const [scaleId, raw] of Object.entries(bounds)) {
        if (!raw || typeof raw !== 'object') continue;
        const scale = chart?.scales?.[scaleId];
        const type = raw.type || scale?.type || (scaleId === 'x' && labels.length ? 'category' : 'linear');
        const min = Number.isFinite(Number(raw.min)) ? Number(raw.min) : undefined;
        const max = Number.isFinite(Number(raw.max)) ? Number(raw.max) : undefined;
        normalized[scaleId] = {
          scaleId,
          type,
          min,
          max,
          minId: raw.minId !== undefined
            ? normalizeId(raw.minId)
            : (type === 'category' && Number.isFinite(min) ? pointIdentityAt(currentPointIds, labels, Math.round(min)) : null),
          maxId: raw.maxId !== undefined
            ? normalizeId(raw.maxId)
            : (type === 'category' && Number.isFinite(max) ? pointIdentityAt(currentPointIds, labels, Math.round(max)) : null)
        };
      }
      userZoom = Object.keys(normalized).length ? normalized : null;
      onZoomStateChange?.({ zoomed: Boolean(userZoom), bounds: userZoom, chart });
    },
    clearUserZoom() {
      userZoom = null;
      onZoomStateChange?.({ zoomed: false, bounds: null, chart });
    },
    resetZoom(transition = 'none') {
      userZoom = null;
      if (!chart) {
        onZoomStateChange?.({ zoomed: false, bounds: null, chart: null });
        return;
      }
      resetInProgress = true;
      try {
        applyScaleBoundsInPlace(chart, null, baseScaleBounds, chart.data?.labels || [], currentPointIds);
        if (typeof chart.resetZoom === 'function') {
          chart.resetZoom(transition);
        } else {
          chart.update?.(transition);
        }
      } finally {
        resetInProgress = false;
      }
      onZoomStateChange?.({ zoomed: false, bounds: null, chart });
    },
    destroy() {
      destroyed = true;
      pendingSpec = null;
      pointerInside = false;
      pointerDown = false;
      detachListeners?.();
      detachListeners = null;
      boundCanvas = null;
      destroyChartInstance();
    }
  };
}
