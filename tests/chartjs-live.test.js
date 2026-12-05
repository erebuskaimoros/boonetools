import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createChartJsLiveAdapter,
  remapTooltipElements,
  resolveDatasetId,
  syncChartJsLive
} from '../src/lib/charts/chartjs-live.js';

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) {
        fn(event);
      }
    },
    listenerCount(type) {
      if (type) return listeners.get(type)?.size || 0;
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    }
  };
}

function createFakeChartClass() {
  const instances = [];

  class FakeChart {
    constructor(canvas, config) {
      this.canvas = canvas;
      this.config = config;
      this.type = config.type;
      this.data = {
        labels: (config.data?.labels || []).slice(),
        datasets: (config.data?.datasets || []).map((ds) => ({ ...ds }))
      };
      this.options = config.options || {};
      this._metas = new Map();
      this._activeElements = [];
      this._tooltipActive = [];
      this._tooltipCaret = null;
      this._zoomed = false;
      this.updateCalls = [];
      this.zoomScaleCalls = 0;
      this.resetZoomCalls = 0;
      this.destroyed = false;

      this.scales = {};
      for (const [id, scaleCfg] of Object.entries(this.options.scales || {})) {
        this.scales[id] = {
          id,
          type: scaleCfg.type || (id === 'x' ? 'category' : 'linear'),
          axis: id === 'x' ? 'x' : 'y',
          options: scaleCfg,
          min: 0,
          max: Math.max(0, this.data.labels.length - 1),
          isHorizontal: () => id === 'x'
        };
      }

      this.tooltip = {
        caretX: 120,
        caretY: 80,
        getActiveElements: () => this._tooltipActive.slice(),
        setActiveElements: (elements, caret) => {
          this._tooltipActive = elements.slice();
          this._tooltipCaret = caret;
        }
      };

      this._recomputeAutoScales();
      instances.push(this);
    }

    _recomputeAutoScales() {
      const lastIdx = Math.max(0, (this.data.labels?.length || 1) - 1);
      for (const [id, scale] of Object.entries(this.scales)) {
        const optMin = scale.options?.min ?? this.options?.scales?.[id]?.min;
        const optMax = scale.options?.max ?? this.options?.scales?.[id]?.max;
        if (scale.type === 'category') {
          scale.min = optMin !== undefined ? optMin : 0;
          scale.max = optMax !== undefined ? optMax : lastIdx;
        } else {
          scale.min = optMin !== undefined ? optMin : 0;
          scale.max = optMax !== undefined ? optMax : 1000;
        }
      }
    }

    getDatasetMeta(index) {
      if (!this._metas.has(index)) {
        const ds = this.data.datasets[index];
        this._metas.set(index, { hidden: ds?.hidden === true ? true : null });
      }
      return this._metas.get(index);
    }

    isDatasetVisible(index) {
      const meta = this.getDatasetMeta(index);
      if (meta.hidden === true) return false;
      if (meta.hidden === false) return true;
      return this.data.datasets[index]?.hidden !== true;
    }

    setDatasetVisibility(index, visible) {
      const meta = this.getDatasetMeta(index);
      meta.hidden = visible ? null : true;
    }

    getActiveElements() {
      return this._activeElements.slice();
    }

    setActiveElements(elements) {
      this._activeElements = elements.slice();
    }

    isZoomedOrPanned() {
      return this._zoomed;
    }

    simulateUserZoom(scaleId, min, max) {
      const scale = this.scales[scaleId];
      scale.options.min = min;
      scale.options.max = max;
      scale.min = min;
      scale.max = max;
      this._zoomed = true;
      this.options?.plugins?.zoom?.zoom?.onZoomComplete?.({ chart: this });
    }

    zoomScale(scaleId, range, transition = 'none') {
      this.zoomScaleCalls += 1;
      const scale = this.scales[scaleId];
      if (scale) {
        scale.options.min = range.min;
        scale.options.max = range.max;
      }
      this._zoomed = true;
      this.update(transition);
    }

    resetZoom(transition = 'default') {
      this.resetZoomCalls += 1;
      this._zoomed = false;
      for (const scale of Object.values(this.scales)) {
        delete scale.options.min;
        delete scale.options.max;
      }
      this.update(transition);
      // Matches real chartjs-plugin-zoom behavior (line 388): resetZoom fires onZoomComplete!
      this.options?.plugins?.zoom?.zoom?.onZoomComplete?.({ chart: this });
    }

    update(mode) {
      this.updateCalls.push(mode);
      this._recomputeAutoScales();
    }

    destroy() {
      this.destroyed = true;
    }
  }

  return { FakeChart, instances };
}

test('resolveDatasetId prefers stable id, falls back to label, and never uses positional index', () => {
  assert.equal(resolveDatasetId({ id: 'vol', label: 'volume' }), 'vol');
  assert.equal(resolveDatasetId({ label: 'fees' }), 'fees');
  assert.equal(resolveDatasetId({ id: '   ', label: 'bps' }), 'bps');
  assert.equal(resolveDatasetId({ data: [1, 2, 3] }), null);
});

test('ID-keyed visibility survives dataset reordering, additions, removals, and preserves LegacyChartTools references', () => {
  const { FakeChart } = createFakeChartClass();
  const canvas = createEventTarget();

  const chart = new FakeChart(canvas, {
    type: 'bar',
    data: {
      labels: ['E1', 'E2'],
      datasets: [
        { id: 'volume', label: 'volume', data: [100, 200] },
        { id: 'fees', label: 'fees', data: [10, 20] },
        { id: 'bps', label: 'bps', data: [5, 6] }
      ]
    },
    options: { scales: { x: {}, yVolume: {} } }
  });

  // Simulate LegacyChartTools WeakMap holding original dataset object references + appending _dailyMean overlay.
  const originalVolumeRef = chart.data.datasets[0];
  const originalFeesRef = chart.data.datasets[1];
  const overlayDataset = { label: '7D AVG · volume', _dailyMean: true, data: [100, 150] };
  chart.data.datasets.push(overlayDataset);

  // User hides `volume` (index 0) and `bps` (index 2). `fees` (index 1) stays visible.
  chart.setDatasetVisibility(0, false);
  chart.setDatasetVisibility(2, false);

  // Reorder datasets AND insert a new dataset at index 0 (`avg30`), while removing `bps`.
  syncChartJsLive(chart, {
    labels: ['E1', 'E2', 'E3'],
    datasets: [
      { id: 'avg30', label: '30d avg', data: [1, 2, 3] },
      { id: 'fees', label: 'fees', data: [10, 20, 35] },
      { id: 'volume', label: 'volume', data: [100, 200, 350] }
    ]
  });

  assert.equal(chart.updateCalls.length, 1);
  assert.equal(chart.updateCalls[0], 'none');

  // Index 0 (`avg30`, brand new) MUST be visible (must NOT inherit `volume`'s old slot-0 hidden flag!).
  assert.equal(chart.data.datasets[0].id, 'avg30');
  assert.equal(chart.isDatasetVisible(0), true);

  // Index 1 (`fees`) MUST stay visible and retain its original object reference with mutated `.data`.
  assert.equal(chart.data.datasets[1], originalFeesRef);
  assert.deepEqual(originalFeesRef.data, [10, 20, 35]);
  assert.equal(chart.isDatasetVisible(1), true);

  // Index 2 (`volume`) MUST stay hidden at its new index and retain its original object reference.
  assert.equal(chart.data.datasets[2], originalVolumeRef);
  assert.deepEqual(originalVolumeRef.data, [100, 200, 350]);
  assert.equal(chart.isDatasetVisible(2), false);

  // Externally appended `_dailyMean` overlay dataset from LegacyChartTools is preserved at the tail.
  assert.equal(chart.data.datasets[3], overlayDataset);
  assert.equal(chart.isDatasetVisible(3), true);
});

test('user-set zoom preserves zoomed date identities in ONE update pass without zoomScale double repaint', () => {
  const { FakeChart } = createFakeChartClass();
  const canvas = createEventTarget();
  const win = createEventTarget();
  const zoomEvents = [];

  const adapter = createChartJsLiveAdapter({
    ChartCtor: FakeChart,
    windowRef: win,
    onZoomStateChange: (event) => zoomEvents.push(event)
  });

  const buildConfig = (days, values) => ({
    type: 'bar',
    data: {
      labels: days,
      datasets: [{ id: 'volume', label: 'volume', data: values }]
    },
    options: {
      plugins: {
        zoom: {
          zoom: { mode: 'x', drag: { enabled: true } }
        }
      },
      scales: {
        x: { type: 'category' },
        yVolume: { type: 'linear', beginAtZero: true }
      }
    }
  });

  const initialDays = ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05'];
  adapter.sync({
    canvas,
    structuralKey: 'ss:90d:day',
    pointIds: initialDays,
    config: buildConfig(initialDays, [10, 20, 30, 40, 50])
  });

  const chart = adapter.getChart();
  assert.equal(adapter.isZoomed(), false);

  // User drags to zoom indices [1..3] (`2026-11-02` .. `2026-11-04`).
  chart.simulateUserZoom('x', 1, 3);
  assert.equal(adapter.isZoomed(), true);
  assert.equal(adapter.getUserZoom().x.minId, '2026-11-02');
  assert.equal(adapter.getUserZoom().x.maxId, '2026-11-04');
  // Unzoomed Y axis must NOT be captured into userZoom.
  assert.equal(adapter.getUserZoom().yVolume, undefined);

  // Live update prepends a recovered earlier day AND appends a new live day.
  const shiftedDays = ['2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06'];
  const result = adapter.sync({
    canvas,
    structuralKey: 'ss:90d:day',
    pointIds: shiftedDays,
    config: buildConfig(shiftedDays, [5, 10, 20, 30, 40, 50, 60])
  });

  assert.equal(result.action, 'updated');
  // Single pass: ZERO calls to zoomScale(), EXACTLY ONE update('none') call!
  assert.equal(chart.zoomScaleCalls, 0);
  assert.deepEqual(chart.updateCalls, ['none']);
  // Zoom window shifted cleanly from [1..3] to [2..4] to remain pinned to `2026-11-02`..`2026-11-04`!
  assert.equal(chart.options.scales.x.min, 2);
  assert.equal(chart.options.scales.x.max, 4);
  assert.equal(chart.scales.x.min, 2);
  assert.equal(chart.scales.x.max, 4);
  // Y axis remained unset/automatic!
  assert.equal(chart.options.scales.yVolume.min, undefined);
  assert.equal(chart.options.scales.yVolume.max, undefined);

  // Resetting zoom clears userZoom even though resetZoom fires onZoomComplete, restoring auto-follow.
  adapter.resetZoom('none');
  assert.equal(adapter.isZoomed(), false);
  assert.equal(chart.options.scales.x.min, undefined);
  assert.equal(chart.options.scales.x.max, undefined);
  assert.equal(zoomEvents.at(-1).zoomed, false);

  adapter.destroy();
});

test('auto-follow stays intact when unzoomed so newly appended live epochs/days expand x bounds automatically', () => {
  const { FakeChart } = createFakeChartClass();
  const canvas = createEventTarget();
  const win = createEventTarget();
  const adapter = createChartJsLiveAdapter({ ChartCtor: FakeChart, windowRef: win });

  const makeSpec = (labels, values) => ({
    canvas,
    structuralKey: 'pair:BTC',
    pointIds: labels,
    config: {
      type: 'bar',
      data: {
        labels,
        datasets: [{ id: 'volume', label: 'volume', data: values }]
      },
      options: { scales: { x: { type: 'category' }, yVolume: { type: 'linear' } } }
    }
  });

  adapter.sync(makeSpec(['E1', 'E2', 'E3'], [10, 20, 30]));
  const chart = adapter.getChart();
  assert.equal(chart.scales.x.min, 0);
  assert.equal(chart.scales.x.max, 2);

  // Appending E4 while unzoomed MUST leave scale.options.min/max undefined so x.max auto-follows to 3!
  adapter.sync(makeSpec(['E1', 'E2', 'E3', 'E4'], [10, 20, 30, 45]));
  assert.equal(chart.options.scales.x.min, undefined);
  assert.equal(chart.options.scales.x.max, undefined);
  assert.equal(chart.scales.x.min, 0);
  assert.equal(chart.scales.x.max, 3);
  assert.deepEqual(chart.updateCalls, ['none']);

  adapter.destroy();
});

test('active tooltip elements remap by point and dataset identity rather than raw array index', () => {
  const { FakeChart } = createFakeChartClass();
  const canvas = createEventTarget();
  const chart = new FakeChart(canvas, {
    type: 'bar',
    data: {
      labels: ['E100', 'E101', 'E102'],
      datasets: [
        { id: 'volume', label: 'volume', data: [10, 20, 30] },
        { id: 'fees', label: 'fees', data: [1, 2, 3] }
      ]
    },
    options: { scales: { x: { type: 'category' } } }
  });

  // Hovering index 1 (`E101`) across both datasets (`volume` at 0, `fees` at 1).
  chart.tooltip.setActiveElements([
    { datasetIndex: 0, index: 1 },
    { datasetIndex: 1, index: 1 }
  ], { x: 120, y: 80 });

  // Datasets swap order AND `E99` is prepended so `E101` moves from index 1 -> index 2!
  const result = syncChartJsLive(chart, {
    labels: ['E99', 'E100', 'E101', 'E102'],
    pointIds: ['E99', 'E100', 'E101', 'E102'],
    previousPointIds: ['E100', 'E101', 'E102'],
    datasets: [
      { id: 'fees', label: 'fees', data: [0.5, 1, 2.5, 3] },
      { id: 'volume', label: 'volume', data: [5, 10, 25, 30] }
    ]
  });

  assert.equal(result.remappedTooltipCount, 2);
  assert.deepEqual(chart.tooltip.getActiveElements(), [
    { datasetIndex: 1, index: 2 }, // volume -> now dataset 1, E101 -> now index 2
    { datasetIndex: 0, index: 2 }  // fees -> now dataset 0, E101 -> now index 2
  ]);

  // If the hovered point disappears completely, remap returns empty list cleanly.
  assert.deepEqual(
    remapTooltipElements([{ datasetId: 'fees', pointId: 'E101' }], chart.data.datasets, ['E103'], ['E103']),
    []
  );
});

test('interaction defer gate coalesces updates while interacting and flushes on leave, outside release, blur, touchcancel, and cleans up on unmount', () => {
  const { FakeChart } = createFakeChartClass();
  const canvas = createEventTarget();
  const win = createEventTarget();
  const adapter = createChartJsLiveAdapter({ ChartCtor: FakeChart, windowRef: win });

  const specFor = (value) => ({
    canvas,
    structuralKey: 'pair:BTC',
    state: { latestFee: value },
    buildConfig: (stateRef) => ({
      type: 'bar',
      data: {
        labels: ['E1'],
        datasets: [{ id: 'fees', label: 'fees', data: [value] }]
      },
      options: {
        scales: { x: { type: 'category' } },
        plugins: {
          tooltip: {
            callbacks: {
              afterBody: () => `fee=${stateRef.current.latestFee}`
            }
          }
        }
      }
    })
  });

  adapter.sync(specFor(10));
  const chart = adapter.getChart();
  assert.equal(chart.options.plugins.tooltip.callbacks.afterBody(), 'fee=10');

  // 1. Hover defers live updates and coalesces multiple updates into the latest one.
  canvas.dispatch('pointerenter');
  assert.equal(adapter.isInteracting(), true);
  assert.equal(adapter.sync(specFor(20)).action, 'deferred');
  assert.equal(adapter.sync(specFor(30)).action, 'deferred');
  assert.equal(adapter.hasPendingUpdate(), true);
  // While deferred, rendered chart & stateRef stay synchronized at 10.
  assert.deepEqual(chart.data.datasets[0].data, [10]);
  assert.equal(chart.options.plugins.tooltip.callbacks.afterBody(), 'fee=10');

  // Leaving canvas flushes the latest coalesced value (30) in ONE pass!
  canvas.dispatch('pointerleave');
  assert.equal(adapter.isInteracting(), false);
  assert.equal(adapter.hasPendingUpdate(), false);
  assert.deepEqual(chart.data.datasets[0].data, [30]);
  assert.equal(chart.options.plugins.tooltip.callbacks.afterBody(), 'fee=30');
  assert.equal(chart.updateCalls.length, 1);

  // 2. Dragging starting inside canvas and releasing OUTSIDE canvas (window pointerup).
  canvas.dispatch('pointerenter');
  canvas.dispatch('pointerdown');
  canvas.dispatch('pointerleave'); // pointer moved outside canvas while still pressed!
  assert.equal(adapter.isInteracting(), true);
  assert.equal(adapter.sync(specFor(40)).action, 'deferred');
  // Releasing pointer on window flushes deferred update!
  win.dispatch('pointerup');
  assert.equal(adapter.isInteracting(), false);
  assert.deepEqual(chart.data.datasets[0].data, [40]);
  assert.equal(chart.options.plugins.tooltip.callbacks.afterBody(), 'fee=40');

  // 3. Window blur while interacting flushes deferred update!
  canvas.dispatch('pointerenter');
  canvas.dispatch('pointerdown');
  assert.equal(adapter.sync(specFor(50)).action, 'deferred');
  win.dispatch('blur');
  assert.equal(adapter.isInteracting(), false);
  assert.deepEqual(chart.data.datasets[0].data, [50]);

  // 4. Touch cancel while dragging flushes deferred update!
  canvas.dispatch('pointerdown');
  assert.equal(adapter.sync(specFor(60)).action, 'deferred');
  canvas.dispatch('touchcancel');
  assert.equal(adapter.isInteracting(), false);
  assert.deepEqual(chart.data.datasets[0].data, [60]);

  // 5. Unmount cleanup detaches EVERY canvas & window listener and drops any queued update!
  canvas.dispatch('pointerenter');
  assert.equal(adapter.sync(specFor(70)).action, 'deferred');
  assert.ok(canvas.listenerCount() > 0);
  assert.ok(win.listenerCount() > 0);

  adapter.destroy();
  assert.equal(chart.destroyed, true);
  assert.equal(canvas.listenerCount(), 0);
  assert.equal(win.listenerCount(), 0);
  assert.equal(adapter.hasPendingUpdate(), false);

  // Late window/canvas events after destroy are harmless no-ops.
  canvas.dispatch('pointerleave');
  win.dispatch('pointerup');
  win.dispatch('blur');
  assert.equal(adapter.getChart(), null);
});

test('structural fallback recreates chart cleanly on structuralKey, canvas, chart type, scale config, or removed series', () => {
  const { FakeChart, instances } = createFakeChartClass();
  const canvasA = createEventTarget();
  const canvasB = createEventTarget();
  const win = createEventTarget();
  const adapter = createChartJsLiveAdapter({ ChartCtor: FakeChart, windowRef: win });

  const baseSpec = (overrides = {}) => ({
    canvas: canvasA,
    structuralKey: 'pair:BTC',
    config: {
      type: 'bar',
      data: {
        labels: ['E1'],
        datasets: [
          { id: 'volume', label: 'volume', data: [10] },
          { id: 'fees', label: 'fees', data: [1] }
        ]
      },
      options: {
        scales: { x: { type: 'category' }, yVolume: { type: 'linear', position: 'left' } }
      }
    },
    ...overrides
  });

  // Initial create (#0)
  assert.equal(adapter.sync(baseSpec()).action, 'created');
  assert.equal(instances.length, 1);

  // Same structural key -> in-place update (no new instance!)
  assert.equal(adapter.sync(baseSpec()).action, 'updated');
  assert.equal(instances.length, 1);
  assert.equal(instances[0].destroyed, false);

  // 1. structuralKey change -> destroy #0, create #1
  assert.equal(adapter.sync(baseSpec({ structuralKey: 'pair:ETH' })).action, 'created');
  assert.equal(instances[0].destroyed, true);
  assert.equal(instances.length, 2);

  // 2. canvas change -> destroy #1, create #2
  assert.equal(adapter.sync(baseSpec({ structuralKey: 'pair:ETH', canvas: canvasB })).action, 'created');
  assert.equal(instances[1].destroyed, true);
  assert.equal(instances.length, 3);

  // 3. chart type change -> destroy #2, create #3
  assert.equal(adapter.sync(baseSpec({
    structuralKey: 'pair:ETH',
    canvas: canvasB,
    config: {
      ...baseSpec().config,
      type: 'line'
    }
  })).action, 'created');
  assert.equal(instances[2].destroyed, true);
  assert.equal(instances.length, 4);

  // 4. axis/scale config change -> destroy #3, create #4
  assert.equal(adapter.sync(baseSpec({
    structuralKey: 'pair:ETH',
    canvas: canvasB,
    config: {
      ...baseSpec().config,
      type: 'line',
      options: {
        scales: {
          x: { type: 'category' },
          yVolume: { type: 'linear', position: 'left' },
          yFees: { type: 'linear', position: 'right' }
        }
      }
    }
  })).action, 'created');
  assert.equal(instances[3].destroyed, true);
  assert.equal(instances.length, 5);

  // 5. removed series with recreateOnRemovedSeries: true -> destroy #4, create #5
  assert.equal(adapter.sync(baseSpec({
    structuralKey: 'pair:ETH',
    canvas: canvasB,
    recreateOnRemovedSeries: true,
    config: {
      ...baseSpec().config,
      type: 'line',
      data: {
        labels: ['E1'],
        datasets: [{ id: 'volume', label: 'volume', data: [10] }]
      },
      options: {
        scales: {
          x: { type: 'category' },
          yVolume: { type: 'linear', position: 'left' },
          yFees: { type: 'linear', position: 'right' }
        }
      }
    }
  })).action, 'created');
  assert.equal(instances[4].destroyed, true);
  assert.equal(instances.length, 6);

  adapter.destroy();
  assert.equal(instances[5].destroyed, true);
});
