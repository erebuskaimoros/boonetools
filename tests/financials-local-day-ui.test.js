import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFinancialsDayDevQueue, createFinancialsDevPlugin } from '../scripts/dev-financials.mjs';
import {
  financialDetailPicker,
  financialMonthPicker,
  financialWeekPicker,
  selectFinancialDetailDay,
  selectFinancialDetailPeriod
} from '../src/lib/financials/day-selection.js';
import {
  fetchFinancialDay,
  fetchFinancialPeriod,
  fetchFinancialPeriodChainFlows
} from '../src/lib/financials/api.js';

test('local picker accepts dates east of UTC and rejects tomorrow west of UTC independently of plotted days', () => {
  const now = Date.parse('2026-10-29T01:00:00Z');
  const west = { now, timeZone: 'America/New_York' };
  assert.equal(financialDetailPicker(west).max, '2026-10-28');
  assert.equal(selectFinancialDetailDay('2026-10-28', west), '2026-10-28');
  assert.equal(selectFinancialDetailDay('2026-10-29', west), '');
  const east = { now: Date.parse('2026-10-29T12:00:00Z'), timeZone: 'Pacific/Kiritimati' };
  assert.equal(financialDetailPicker(east).max, '2026-10-30');
  assert.equal(selectFinancialDetailDay('2026-10-30', east), '2026-10-30');
  assert.equal(selectFinancialDetailDay('2026-02-30', east), '');
  assert.equal(selectFinancialDetailDay('2021-04-12', east), '');
});

test('the current UTC chart bar opens local today across the evening date boundary', () => {
  const options = { now: Date.parse('2026-10-30T02:55:00Z'), timeZone: 'America/New_York', source: 'chart' };
  assert.equal(selectFinancialDetailDay('2026-10-30', options), '2026-10-29',
    'clicking the current partial UTC bar must open today instead of clearing the swap list');
  assert.equal(selectFinancialDetailDay('2026-10-29', options), '2026-10-29');
  assert.equal(selectFinancialDetailDay('2026-10-28', options), '2026-10-28',
    'historical chart labels preserve the existing calendar-day selection');
  assert.equal(selectFinancialDetailDay('2026-10-31', options), '', 'future UTC bars are invalid');
  assert.equal(selectFinancialDetailDay('2026-10-30', { ...options, source: 'picker' }), '',
    'manual date entry must still reject tomorrow locally');
});

test('current UTC chart selection follows local today east of UTC and after DST changes', () => {
  const east = { now: Date.parse('2026-10-29T12:30:00Z'), timeZone: 'Pacific/Kiritimati', source: 'chart' };
  assert.equal(selectFinancialDetailDay('2026-10-29', east), '2026-10-30');
  assert.equal(selectFinancialDetailDay('2026-10-30', east), '',
    'a future UTC chart bucket stays invalid even if that local day has already begun');
  assert.equal(selectFinancialDetailDay('2026-11-02', {
    now: Date.parse('2026-11-02T04:30:00Z'), timeZone: 'America/New_York', source: 'chart'
  }), '2026-11-01');
  assert.equal(selectFinancialDetailDay('2026-11-02', {
    now: Date.parse('2026-11-02T05:30:00Z'), timeZone: 'America/New_York', source: 'chart'
  }), '2026-11-02');
});

test('frontend day request includes the selected browser timezone', async t => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(new URL(url, 'https://example.test'));
    return { ok: true, headers: new Headers(), json: async () => ({ day: '2026-10-29' }) };
  });
  await fetchFinancialDay('2026-10-29', { timeZone: 'America/New_York' });
  assert.equal(urls[0].searchParams.get('day'), '2026-10-29');
  assert.equal(urls[0].searchParams.get('timeZone'), 'America/New_York');
});

test('dev day cache isolates local and UTC windows for the same calendar date', async t => {
  const now = Date.parse('2026-11-03T12:00:00Z'), calls = [];
  const queue = createFinancialsDayDevQueue({ now: () => now, requestJson: async route => {
    calls.push(route);
    if (route === '/health') return { inSync: true, lastAggregated: { timestamp: now / 1000 } };
    const query = new URL(route, 'https://example.test').searchParams;
    if (route.startsWith('/history/earnings')) {
      const from = Number(query.get('from'));
      const duration = query.get('interval') === 'day' ? 86400 : 300 * Number(query.get('count'));
      return { intervals: [{ startTime: from, endTime: from + duration, pools: [] }] };
    }
    return { actions: [] };
  } });
  t.after(() => queue.stop());
  queue.read('2026-10-29', 'UTC');
  await queue.idle();
  assert.equal(queue.read('2026-10-29', 'UTC').loading, false);
  const initial = queue.read('2026-10-29', 'America/New_York');
  assert.equal(initial.loading, true, 'a UTC cache entry must not be served for a local calendar day');
  await queue.idle();
  const local = queue.read('2026-10-29', 'America/New_York');
  assert.equal(local.timeZone, 'America/New_York');
  assert.equal(local.windowFrom, '2026-10-29T04:00:00.000Z');
  assert.equal(local.windowTo, '2026-10-30T04:00:00.000Z');
  assert.equal(local.through, local.windowTo);
  assert.equal(calls.filter(route => route === '/health').length, 2);
});

test('dev ranks non-RUNE swaps by priced fees over the full 25-hour local day', async t => {
  const from = Date.parse('2026-11-01T04:00:00Z') / 1000, to = Date.parse('2026-11-02T05:00:00Z') / 1000;
  const now = Date.parse('2026-11-03T12:00:00Z');
  const action = (txId, at, amount, liquidityFee) => ({ type: 'swap', status: 'success',
    date: String(BigInt(at) * 1000000000n), in: [{ txID: txId, coins: [{ asset: 'BTC.BTC', amount }] }],
    out: [{ coins: [{ asset: 'ETH.ETH', amount: '100000000' }] }],
    metadata: { swap: { inPriceUSD: '60000', liquidityFee } } });
  const queue = createFinancialsDayDevQueue({ now: () => now, requestJson: async route => {
    if (route === '/health') return { inSync: true, lastAggregated: { timestamp: to } };
    if (route.startsWith('/history/earnings')) {
      const params = new URL(route, 'https://example.test').searchParams;
      assert.equal(params.get('from'), String(from));
      assert.equal(params.get('interval'), '5min');
      assert.equal(params.get('count'), '300');
      return { intervals: [{ startTime: from, endTime: to, pools: [], runePriceUSD: '0.5' }] };
    }
    return { actions: [action('MIDNIGHT-NEXT-DAY', to, '100000000', '99900000000'),
      action('SMALL-HIGH-FEE', to - 1, '1000000', '10000000000'),
      action('LARGE-LOW-FEE', from + 1, '100000000', '100000000'),
      action('PREVIOUS-DAY', from - 1, '100000000', '99900000000')] };
  } });
  t.after(() => queue.stop());
  queue.read('2026-11-01', 'America/New_York'); await queue.idle();
  const detail = queue.read('2026-11-01', 'America/New_York');
  assert.equal(detail.partial, false);
  assert.deepEqual(detail.swaps.map(row => [row.txId, row.feeUsd]), [['SMALL-HIGH-FEE', 50], ['LARGE-LOW-FEE', 0.5]]);
  assert.equal(detail.windowFrom, '2026-11-01T04:00:00.000Z');
  assert.equal(detail.windowTo, '2026-11-02T05:00:00.000Z');
});

test('dev endpoint forwards the timezone and rejects an invalid zone before queue access', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'financials-local-day-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reads = []; let middleware;
  const plugin = createFinancialsDevPlugin({ root,
    days: { start() {}, async stop() {}, read(day, timeZone) { reads.push({ day, timeZone }); return { day, timeZone }; } },
    createService: () => ({ async stop() {} }), createHourlyService: () => ({ async stop() {} }) });
  t.after(() => plugin.closeBundle());
  await plugin.configureServer({ middlewares: { use(fn) { middleware = fn; } } });
  const request = async url => {
    const response = { statusCode: 200, setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await middleware({ url, method: 'GET' }, response, () => assert.fail('wrong route'));
    return response;
  };
  const response = await request('/__financials?day=2026-10-29&timeZone=America%2FNew_York');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(reads, [{ day: '2026-10-29', timeZone: 'America/New_York' }]);
  const invalid = await request('/__financials?day=2026-10-29&timeZone=Invalid%2FZone');
  assert.equal(invalid.statusCode, 400);
  assert.equal(reads.length, 1);
});

test('selectFinancialDetailPeriod normalizes hour, day, week, and month selections', () => {
  const now = Date.parse('2026-11-12T15:45:00Z');
  const timeZone = 'America/New_York';
  assert.deepEqual(selectFinancialDetailPeriod('2026-11-12T14:00:00.000Z', 'hour', { now, timeZone }), {
    period: 'hour', start: '2026-11-12T14:00:00Z', endDay: '2026-11-12', timeZone
  });
  assert.equal(selectFinancialDetailPeriod('2026-11-12T16:00:00Z', 'hour', { now, timeZone }), null);
  assert.deepEqual(selectFinancialDetailPeriod('2026-11-12', 'week', { now, timeZone, source: 'chart' }), {
    period: 'week', start: '2026-11-09', endDay: '2026-11-15', timeZone: 'UTC'
  });
  assert.deepEqual(selectFinancialDetailPeriod('2026-11-12', 'month', { now, timeZone, source: 'chart' }), {
    period: 'month', start: '2026-11', endDay: '2026-11-30', timeZone: 'UTC'
  });
  assert.equal(selectFinancialDetailPeriod('2026-12', 'month', { now, timeZone }), null);
  assert.deepEqual(financialWeekPicker({ now }), { min: '2021-04-12', max: '2026-11-12' });
  assert.deepEqual(financialMonthPicker({ now }), { min: '2021-04', max: '2026-11' });
});

test('multi-grain frontend fetch helpers encode period, start, and chain-flows view', async t => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(new URL(url, 'https://example.test'));
    return { ok: true, headers: new Headers(), json: async () => ({ ok: true }) };
  });
  await fetchFinancialPeriod('week', '2026-11-09');
  assert.equal(urls[0].searchParams.get('period'), 'week');
  assert.equal(urls[0].searchParams.get('start'), '2026-11-09');
  assert.equal(urls[0].searchParams.get('view'), null);

  await fetchFinancialPeriodChainFlows('month', '2026-11');
  assert.equal(urls[1].searchParams.get('period'), 'month');
  assert.equal(urls[1].searchParams.get('start'), '2026-11');
  assert.equal(urls[1].searchParams.get('view'), 'chain-flows');

  await fetchFinancialPeriod('day', '2026-11-09', { timeZone: 'America/New_York' });
  assert.equal(urls[2].searchParams.get('day'), '2026-11-09');
  assert.equal(urls[2].searchParams.get('timeZone'), 'America/New_York');
});
