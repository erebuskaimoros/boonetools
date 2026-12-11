import assert from 'node:assert/strict';
import test from 'node:test';
import { createSpecMemoizer, createTimeSeriesController, DEFAULT_INTERACTION_CAP_MS } from '../src/lib/charts/controller.js';
import { buildFinancialEChartsOption } from '../src/lib/financials/echarts-options.js';

function makeRows(tailVolume = 1000, { count = 10, startDay = 1 } = {}) {
  return Array.from({ length: count }, (_, index) => ({
    day: `2026-09-${String(startDay + index).padStart(2, '0')}`,
    volumeUsd: index === count - 1 ? tailVolume : (index + 1) * 100,
    volumeRune: index === count - 1 ? tailVolume / 2 : (index + 1) * 50,
    incomeUsd: index === count - 1 ? tailVolume / 10 : (index + 1) * 10,
    incomeRune: index === count - 1 ? tailVolume / 20 : (index + 1) * 5,
    feesRune: 1,
    reserveEmissionsRune: 0.5,
    revshareRune: 0.1,
    grossIncomeRune: 1.5,
    reconciliationAdjustmentRune: 0,
    bondingEarningsRune: 2,
    activeBondRune: 1000,
    bondingApr: 5,
    runePriceUsd: index === count - 1 ? 2.1 : 2.0,
    partial: index === count - 1,
    through: Date.parse('2026-09-10T12:00:00Z') / 1000
  }));
}

function createFakeChart({ inGrid = () => true } = {}) {
  const listeners = new Map();
  const zrListeners = new Map();
  const setOptionCalls = [];
  let disposed = false;

  const add = (map, event, fn) => {
    if (!map.has(event)) map.set(event, new Set());
    map.get(event).add(fn);
  };
  const remove = (map, event, fn) => {
    map.get(event)?.delete(fn);
  };
  const emit = (map, event, payload) => {
    for (const fn of [...(map.get(event) || [])]) fn(payload);
  };

  const zr = {
    on: (event, fn) => add(zrListeners, event, fn),
    off: (event, fn) => remove(zrListeners, event, fn),
    emit: (event, payload) => emit(zrListeners, event, payload),
    listenerCount: (event) => zrListeners.get(event)?.size || 0
  };

  const chart = {
    on: (event, fn) => add(listeners, event, fn),
    off: (event, fn) => remove(listeners, event, fn),
    getZr: () => zr,
    containPixel: (_finder, pixel) => inGrid(pixel),
    convertFromPixel: () => 0,
    getOption: () => ({ dataZoom: [{ id: 'financials-window', startValue: 0, endValue: 9 }] }),
    dispatchAction() {},
    resize() {},
    setOption(option, opts) {
      setOptionCalls.push({ option, opts });
    },
    dispose() { disposed = true; },
    isDisposed: () => disposed
  };

  return { chart, zr, setOptionCalls };
}

function createFakeWindow() {
  const listeners = new Map();
  return {
    addEventListener(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    removeEventListener(event, fn) {
      listeners.get(event)?.delete(fn);
    },
    emit(event, payload = {}) {
      for (const fn of [...(listeners.get(event) || [])]) fn(payload);
    },
    listenerCount(event) {
      return listeners.get(event)?.size || 0;
    }
  };
}

function createFakeClock(initialMs = 1_000_000) {
  let currentMs = initialMs;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => currentMs,
    setTimeout(fn, delay) {
      const id = nextId++;
      timers.set(id, { fn, runAt: currentMs + Math.max(0, delay) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      currentMs += ms;
      while (true) {
        let due = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.runAt <= currentMs && (!due || entry.runAt < due.entry.runAt)) {
            due = { id, entry };
          }
        }
        if (!due) break;
        timers.delete(due.id);
        due.entry.fn();
      }
    },
    pendingCount: () => timers.size
  };
}

test('M4: interaction defer gate blocks live repaints while hovering/dragging and flushes on leave, outside release, touchcancel, blur, and 60s safety cap', () => {
  let inside = true;
  const { chart, zr, setOptionCalls } = createFakeChart({ inGrid: () => inside });
  const win = createFakeWindow();
  const clock = createFakeClock();

  const controller = createTimeSeriesController(
    chart,
    { points: makeRows(1000), options: { currency: 'usd', hidden: [] }, window: null },
    {
      buildOption: buildFinancialEChartsOption,
      width: () => 1000,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      window: win
    }
  );

  assert.equal(setOptionCalls.length, 1, 'initial mount renders once');

  // 1. Hover inside grid -> live tail updates defer cleanly!
  zr.emit('mousemove', { offsetX: 200, offsetY: 120 });
  controller.update({ points: makeRows(1100), options: { currency: 'usd', hidden: [] } });
  controller.update({ points: makeRows(1200), options: { currency: 'usd', hidden: [] } });
  assert.equal(setOptionCalls.length, 1, 'never repaints mid-hover');

  // Leave grid -> flushes latest coalesced state (1200) once!
  zr.emit('globalout', {});
  assert.equal(setOptionCalls.length, 2);
  assert.equal(setOptionCalls.at(-1).option.series[0].data.at(-1), 1200);

  // 2. Drag started inside grid, pointer moves out, then released outside chart via window pointerup!
  zr.emit('mousedown', { offsetX: 200, offsetY: 120 });
  zr.emit('globalout', {});
  controller.update({ points: makeRows(1300), options: { currency: 'usd', hidden: [] } });
  assert.equal(setOptionCalls.length, 2, 'still deferred while pointerDown even after globalout');
  win.emit('pointerup');
  assert.equal(setOptionCalls.length, 3, 'outside pointerup flushes deferred state');
  assert.equal(setOptionCalls.at(-1).option.series[0].data.at(-1), 1300);

  // 3. Touch drag canceled via window touchcancel -> flushes cleanly!
  zr.emit('mousedown', { offsetX: 200, offsetY: 120 });
  controller.update({ points: makeRows(1400), options: { currency: 'usd', hidden: [] } });
  assert.equal(setOptionCalls.length, 3);
  win.emit('touchcancel');
  assert.equal(setOptionCalls.length, 4);
  assert.equal(setOptionCalls.at(-1).option.series[0].data.at(-1), 1400);

  // 4. Window blur clears both pointerInGrid & pointerDown and flushes!
  inside = true;
  zr.emit('mousemove', { offsetX: 200, offsetY: 120 });
  zr.emit('mousedown', { offsetX: 200, offsetY: 120 });
  controller.update({ points: makeRows(1500), options: { currency: 'usd', hidden: [] } });
  assert.equal(setOptionCalls.length, 4);
  win.emit('blur');
  assert.equal(setOptionCalls.length, 5);
  assert.equal(setOptionCalls.at(-1).option.series[0].data.at(-1), 1500);

  // 5. 60s safety cap force-flushes if cursor stays parked in grid!
  inside = true;
  zr.emit('mousemove', { offsetX: 200, offsetY: 120 });
  controller.update({ points: makeRows(1600), options: { currency: 'usd', hidden: [] } });
  assert.equal(setOptionCalls.length, 5);
  clock.advance(DEFAULT_INTERACTION_CAP_MS - 1);
  assert.equal(setOptionCalls.length, 5, 'still deferred before 60s cap');
  clock.advance(1);
  assert.equal(setOptionCalls.length, 6, '60s safety cap force-flushes parked hover');
  assert.equal(setOptionCalls.at(-1).option.series[0].data.at(-1), 1600);

  // 6. Destroy cleans up ALL zr and window listeners + pending timers!
  controller.update({ points: makeRows(1700), options: { currency: 'usd', hidden: [] } });
  assert.ok(clock.pendingCount() > 0);
  controller.destroy();
  assert.equal(clock.pendingCount(), 0);
  assert.equal(win.listenerCount('pointerup'), 0);
  assert.equal(win.listenerCount('mouseup'), 0);
  assert.equal(win.listenerCount('touchcancel'), 0);
  assert.equal(win.listenerCount('blur'), 0);
  assert.equal(zr.listenerCount('mousemove'), 0);
  assert.equal(zr.listenerCount('mousedown'), 0);
  assert.equal(zr.listenerCount('mouseup'), 0);
  assert.equal(zr.listenerCount('globalout'), 0);
});

test('M4: liveThrottleMs coalesces rapid live ticks while user controls (currency/range/lineMetric/hidden) flush immediately', () => {
  const { chart, setOptionCalls } = createFakeChart();
  const win = createFakeWindow();
  const clock = createFakeClock();

  const controller = createTimeSeriesController(
    chart,
    { points: makeRows(1000), options: { currency: 'usd', lineMetric: 'runePriceUsd', hidden: [] }, window: null },
    {
      buildOption: buildFinancialEChartsOption,
      width: () => 1000,
      liveThrottleMs: 15_000,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      window: win
    }
  );
  assert.equal(setOptionCalls.length, 1);

  // Rapid live ticks within 15s coalesce into 1 scheduled render at t=15s.
  clock.advance(4_000);
  controller.update({ points: makeRows(1050), options: { currency: 'usd', lineMetric: 'runePriceUsd', hidden: [] } });
  clock.advance(4_000);
  controller.update({ points: makeRows(1150), options: { currency: 'usd', lineMetric: 'runePriceUsd', hidden: [] } });
  assert.equal(setOptionCalls.length, 1, 'throttled inside 15s window');

  clock.advance(7_000);
  assert.equal(setOptionCalls.length, 2, 'coalesced live update flushes at 15s');
  assert.equal(setOptionCalls.at(-1).option.series[0].data.at(-1), 1150);

  // User control change (currency usd -> rune) flushes IMMEDIATELY even 1s after render!
  clock.advance(1_000);
  controller.update({ points: makeRows(1150), options: { currency: 'rune', lineMetric: 'runePriceUsd', hidden: [] } });
  assert.equal(setOptionCalls.length, 3, 'currency switch flushes immediately');
  assert.match(setOptionCalls.at(-1).option.yAxis[0].name, /RUNE/);

  // User range change (10 -> 15 points) flushes IMMEDIATELY!
  clock.advance(1_000);
  controller.update({ points: makeRows(1200, { count: 15 }), options: { currency: 'rune', lineMetric: 'runePriceUsd', hidden: [] } });
  assert.equal(setOptionCalls.length, 4, 'range switch flushes immediately');

  // User lineMetric switch flushes IMMEDIATELY!
  clock.advance(1_000);
  controller.update({ points: makeRows(1200, { count: 15 }), options: { currency: 'rune', lineMetric: 'bondingApr', hidden: [] } });
  assert.equal(setOptionCalls.length, 5, 'line metric toggle flushes immediately');

  controller.destroy();
});

test('M4: conservative tail-only merge skips dataZoom ONLY when structureKey is proven identical and only tail values changed', () => {
  const { chart, setOptionCalls } = createFakeChart();
  const clock = createFakeClock();

  const controller = createTimeSeriesController(
    chart,
    { points: makeRows(1000), options: { currency: 'usd', hidden: [] }, window: null },
    {
      buildOption: buildFinancialEChartsOption,
      width: () => 1000,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      window: null
    }
  );
  assert.deepEqual(setOptionCalls[0].opts.replaceMerge, ['series', 'yAxis', 'dataZoom']);
  assert.ok(setOptionCalls[0].option.dataZoom);

  // 1. Only tail value changed, identical structure -> tail-only merge skips dataZoom!
  controller.update({ points: makeRows(1500), options: { currency: 'usd', hidden: [] } });
  assert.deepEqual(setOptionCalls[1].opts.replaceMerge, ['series', 'yAxis']);
  assert.equal('dataZoom' in setOptionCalls[1].option, false, 'tail-only merge omits dataZoom');

  // 2. Non-tail historical value changed (index 2) -> conservative fallback to full merge!
  const historicalEdit = makeRows(1500);
  historicalEdit[2] = { ...historicalEdit[2], volumeUsd: 99999 };
  controller.update({ points: historicalEdit, options: { currency: 'usd', hidden: [] } });
  assert.deepEqual(setOptionCalls[2].opts.replaceMerge, ['series', 'yAxis', 'dataZoom']);
  assert.ok(setOptionCalls[2].option.dataZoom);

  // 3. Currency/unit structural change -> full merge!
  controller.update({ points: historicalEdit, options: { currency: 'rune', hidden: [] } });
  assert.deepEqual(setOptionCalls[3].opts.replaceMerge, ['series', 'yAxis', 'dataZoom']);

  // 4. Hidden series toggle -> full merge!
  controller.update({ points: historicalEdit, options: { currency: 'rune', hidden: ['volume'] } });
  assert.deepEqual(setOptionCalls[4].opts.replaceMerge, ['series', 'yAxis', 'dataZoom']);

  // 5. Midnight rollover adding/shifting day keys -> full merge!
  controller.update({ points: makeRows(1600, { startDay: 2 }), options: { currency: 'rune', hidden: ['volume'] } });
  assert.deepEqual(setOptionCalls[5].opts.replaceMerge, ['series', 'yAxis', 'dataZoom']);

  controller.destroy();
});

test('M4: createSpecMemoizer avoids redundant buildOption calls when rows/units are unchanged', () => {
  let calls = 0;
  const build = (rows, opts) => {
    calls++;
    return buildFinancialEChartsOption(rows, opts);
  };
  const memo = createSpecMemoizer();
  const rows = makeRows(1000);

  const spec1 = memo(build, rows, { currency: 'usd', hidden: [] });
  const spec2 = memo(build, rows, { currency: 'usd', hidden: ['volume'] });
  const spec3 = memo(build, rows, { currency: 'usd', hidden: ['volume'], window: { startDay: '2026-09-02', endDay: '2026-09-08' } });
  assert.equal(calls, 1, 'hidden/window changes reuse memoized _spec');
  assert.equal(spec1, spec2);
  assert.equal(spec2, spec3);

  const spec4 = memo(build, rows, { currency: 'rune', hidden: [] });
  assert.equal(calls, 2, 'currency change recomputes _spec');
  assert.notEqual(spec4, spec1);

  const spec5 = memo(build, makeRows(1100), { currency: 'rune', hidden: [] });
  assert.equal(calls, 3, 'new rows reference recomputes _spec');
  assert.notEqual(spec5, spec4);
});

test('M4: deferOnHover: false renders live tail updates immediately while hovering, while still deferring during pointer drag', () => {
  const { chart, zr, setOptionCalls } = createFakeChart({ inGrid: () => true });
  const win = createFakeWindow();
  const clock = createFakeClock();

  const controller = createTimeSeriesController(
    chart,
    { points: makeRows(1000), options: { currency: 'usd', hidden: [] }, window: null },
    {
      buildOption: buildFinancialEChartsOption,
      width: () => 1000,
      deferOnHover: false,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      window: win
    }
  );
  assert.equal(setOptionCalls.length, 1);

  // Hovering inside the grid should NOT defer live per-block updates.
  zr.emit('mousemove', { offsetX: 200, offsetY: 120 });
  controller.update({ points: makeRows(1100), options: { currency: 'usd', hidden: [] } });
  assert.equal(setOptionCalls.length, 2, 'live update renders immediately during hover');
  assert.equal(setOptionCalls.at(-1).option.series[0].data.at(-1), 1100);

  // Active pointer drag (mousedown) still defers until release so drag-zoom stays intact.
  zr.emit('mousedown', { offsetX: 200, offsetY: 120 });
  controller.update({ points: makeRows(1200), options: { currency: 'usd', hidden: [] } });
  assert.equal(setOptionCalls.length, 2, 'still defers while dragging');
  zr.emit('mouseup', { offsetX: 240, offsetY: 120 });
  assert.equal(setOptionCalls.length, 3, 'flushes deferred update immediately on mouseup');
  assert.equal(setOptionCalls.at(-1).option.series[0].data.at(-1), 1200);

  controller.destroy();
});
