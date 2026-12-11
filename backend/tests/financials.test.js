import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BinaryWriter } from 'cosmjs-types/binary.js';
import {
  appendFinancialsLivePoint, buildFinancialsPoints, buildLiveFinancialsPoint, dailyBondingApr, daySeconds, financialsWindow,
  FINANCIALS_START_DAY, summarizeFinancials
} from '../../shared/financials/model.js';
import {
  createFinancialLiveBucketStore, decodeActiveBond, decodeBondModuleRuneE8, fetchFinancialBondDay, fetchFinancialHistory,
  fetchFinancialLiveTotals, fetchFinancialTotalBondAtHeight, findFinancialClosingBlock
} from '../src/shared/financials-history.js';
import { createFinancialsService, shouldRefreshCompletedFinancialDay } from '../src/shared/financials-service.js';
import { loadTotalBondSeed } from '../src/shared/total-bond-seed.js';

const DAY = 86400;
const from = daySeconds('2026-08-01');
const interval = (index, fields = {}) => ({ startTime: String(from + index * DAY), endTime: String(from + (index + 1) * DAY), ...fields });
function nodeResponse(nodes) {
  const response = BinaryWriter.create();
  for (const node of nodes) {
    const writer = BinaryWriter.create();
    writer.uint32(18).string(node.status || 'Active');
    if (node.bond != null) writer.uint32(74).string(node.bond);
    writer.uint32(56).int64(BigInt(node.since || 1));
    // An unneeded field must not disrupt decoding the stable bond fields.
    writer.uint32(34).string('test-validator-key');
    response.uint32(10).bytes(writer.finish());
  }
  return Buffer.from(response.finish()).toString('base64');
}

test('Financials defaults to exactly 30 completed UTC days and all-time begins at mainnet', () => {
  const window = financialsWindow(undefined, Date.parse('2026-09-10T05:00:00Z'));
  assert.equal(window.from, daySeconds('2026-08-11'));
  assert.equal(window.to, daySeconds('2026-09-10'));
  assert.equal((window.to - window.from) / DAY, 30);
  assert.equal(financialsWindow('all').from, daySeconds(FINANCIALS_START_DAY));
  assert.throws(() => financialsWindow('5000d'), /Unknown/);
  assert.throws(() => daySeconds('2026-02-30'), /Invalid/);
});

test('Protocol volume uses Midgard cents and income includes emissions at the matching daily price', () => {
  const points = buildFinancialsPoints({
    from, to: from + DAY * 2,
    swaps: [interval(1, { totalVolumeUSD: '50000', totalVolume: '90000000000' }), interval(0, { totalVolumeUSD: '123456', totalVolume: '100000000000' })],
    earnings: [interval(0, { earnings: '3000000000', liquidityFees: '2000000000', blockRewards: '1000000000', bondingEarnings: '1000000000', runePriceUSD: '2' }), interval(1, { earnings: '3000000000', runePriceUSD: '4' })],
    bonds: { '2026-08-01': { activeBondE8: '100000000000', height: 100, timestamp: from + DAY - 2 } }
  });
  assert.equal(points[0].volumeUsd, 1234.56);
  assert.equal(points[0].volumeRune, 1000);
  assert.equal(points[0].incomeRune, 30);
  assert.equal(points[0].incomeUsd, 60);
  assert.equal(points[1].incomeUsd, 120);
  assert.equal(points[0].bondingApr, 365);
  assert.equal(points[1].bondingApr, null);
});

test('Unavailable days and prices remain gaps while observed zero earnings produce zero APR', () => {
  const points = buildFinancialsPoints({ from, to: from + DAY * 3,
    swaps: [interval(0, { totalVolumeUSD: '0', totalVolume: '0' })],
    earnings: [interval(0, { earnings: '0', bondingEarnings: '0', runePriceUSD: '2' }), interval(2, { earnings: '100000000', runePriceUSD: 'NaN' })],
    bonds: { '2026-08-01': { activeBondE8: '100000000' } }
  });
  assert.equal(points[0].volumeUsd, 0);
  assert.equal(points[0].incomeUsd, 0);
  assert.equal(points[0].bondingApr, 0);
  assert.equal(points[1].incomeRune, null);
  assert.equal(points[1].volumeUsd, null);
  assert.equal(points[2].incomeRune, 1);
  assert.equal(points[2].incomeUsd, null);
  assert.equal(dailyBondingApr('1', '0'), null);
  assert.equal(dailyBondingApr(null, '100'), null);
});

test('Summary averages use only observed days and never turn a missing period into a zero total', () => {
  const points = [{ volumeUsd: 100, incomeUsd: 20, bondingApr: 10, day: '2026-08-01' },
    { volumeUsd: null, incomeUsd: null, bondingApr: null, day: '2026-08-02' },
    { volumeUsd: 0, incomeUsd: 0, bondingApr: 0, day: '2026-08-03' }];
  const summary = summarizeFinancials(points);
  assert.deepEqual(summary.income, { value: 20, days: 2 });
  assert.equal(summary.averageDailyIncome, 10);
  assert.equal(summary.averageApr, 5);
  assert.equal(summary.latestApr, 0);
  assert.equal(summarizeFinancials([]).volume.value, null);
});

test('Unbonding reduces the next daily denominator without being treated as negative earnings', () => {
  const points = buildFinancialsPoints({ from, to: from + 2 * DAY,
    earnings: [0, 1].map((day) => interval(day, { earnings: '20000000000', bondingEarnings: '10000000000', runePriceUSD: '1' })),
    bonds: {
      '2026-08-01': { activeBondE8: '100000000000000' },
      '2026-08-02': { activeBondE8: '80000000000000' }
    }
  });
  assert.equal(points[0].activeBondRune, 1000000);
  assert.equal(points[1].activeBondRune, 800000);
  assert.equal(points[0].incomeRune, 200);
  assert.equal(points[1].incomeRune, 200);
  assert.ok(Math.abs(points[0].bondingApr - 3.65) < 1e-12);
  assert.equal(points[1].bondingApr, 4.5625);
});

test('Short or misaligned intervals cannot masquerade as completed UTC days', () => {
  const points = buildFinancialsPoints({ from, to: from + DAY, earnings: [
    { startTime: from, endTime: from + DAY - 100, earnings: '100000000', runePriceUSD: '2' }
  ] });
  assert.equal(points[0].incomeUsd, null);
});

test('Live APR annualizes only elapsed covered time and partial days do not dilute daily averages', () => {
  const point = buildLiveFinancialsPoint({ from, through: from + DAY / 4,
    swaps: { totalVolume: '100000000000', totalVolumeUSD: '50000' },
    earnings: { earnings: '3000000000', bondingEarnings: '1000000000', runePriceUSD: '2' },
    bond: { activeBondE8: '100000000000' }
  });
  assert.equal(point.partial, true);
  assert.equal(point.incomeUsd, 60);
  assert.equal(point.bondingApr, 1460);
  assert.equal(point.elapsedSeconds, DAY / 4);
  const summary = summarizeFinancials([
    { day: '2026-07-31', volumeUsd: 100, incomeUsd: 20, bondingApr: 10 }, point
  ]);
  assert.equal(summary.income.value, 80);
  assert.equal(summary.averageDailyIncome, 20);
  assert.equal(summary.averageApr, 10);
  assert.equal(summary.aprDays, 2);
  assert.equal(summary.averageAprDays, 1);
  assert.equal(buildLiveFinancialsPoint({ from }).incomeRune, null);
  assert.equal(dailyBondingApr('1', '100', 0), null);
});

test('Live day replaces any duplicate and keeps rolling ranges at 30 calendar days across midnight', () => {
  const rows = Array.from({ length: 31 }, (_, index) => ({ day: new Date((from + index * DAY) * 1000).toISOString().slice(0, 10) }));
  const today = { ...rows.at(-1), partial: true, volumeUsd: 10 };
  const points = appendFinancialsLivePoint(rows, today, '30d');
  assert.equal(points.length, 30);
  assert.equal(points[0].day, '2026-08-02');
  assert.equal(points.at(-1).volumeUsd, 10);
  assert.equal(appendFinancialsLivePoint(rows, today, 'all').length, 31);
});

test('Live totals sum completed five-minute buckets exactly and ignore future zero placeholders', async () => {
  const calls = [];
  const getJson = async (url) => {
    calls.push(new URL(url, 'https://provider.invalid'));
    return { intervals: Array.from({ length: 3 }, (_, i) => ({
      startTime: from + i * 300, endTime: from + (i + 1) * 300,
      totalVolume: '9007199254740993', totalVolumeUSD: '150',
      earnings: '30', liquidityFees: '20', blockRewards: '10', bondingEarnings: '15', runePriceUSD: String(i + 1)
    })) };
  };
  const result = await fetchFinancialLiveTotals(from, from + 600, { getJson });
  assert.equal(result.swaps.totalVolume, '18014398509481986');
  assert.equal(result.swaps.totalVolumeUSD, '300');
  assert.equal(result.earnings.earnings, '60');
  assert.equal(result.earnings.runePriceUSD, '2');
  assert.equal(calls[0].searchParams.get('interval'), '5min');
  assert.equal(calls[0].searchParams.get('count'), '2');
  assert.equal(calls[0].searchParams.has('to'), false);
  await assert.rejects(fetchFinancialLiveTotals(from, from + 600, { getJson: async (url) => {
    const result = await getJson(url); result.intervals.splice(1, 1); return result;
  } }), /Incomplete live/);
});

test('Live Financials accepts signed block rewards without freezing today at the first negative bucket', async () => {
  const getJson = async () => ({ intervals: [
    { startTime: from, endTime: from + 300, totalVolume: '100', totalVolumeUSD: '10',
      earnings: '22', liquidityFees: '20', blockRewards: '2', bondingEarnings: '10', runePriceUSD: '2' },
    { startTime: from + 300, endTime: from + 600, totalVolume: '200', totalVolumeUSD: '20',
      earnings: '15', liquidityFees: '20', blockRewards: '-5', bondingEarnings: '8', runePriceUSD: '2' }
  ] });
  const totals = await fetchFinancialLiveTotals(from, from + 600, { getJson });
  assert.equal(totals.earnings.blockRewards, '-3');
  assert.equal(totals.earnings.earnings, '37');
  const point = buildLiveFinancialsPoint({ from, through: from + 600, ...totals });
  assert.equal(point.blockRewardsRune, -3e-8);
  assert.equal(point.incomeRune, 37e-8);
});

test('Signed block rewards retain their sign in completed days and malformed live values still fail', async () => {
  const [day] = buildFinancialsPoints({ from, to: from + DAY,
    earnings: [interval(0, { earnings: '15', liquidityFees: '20', blockRewards: '-5', bondingEarnings: '8', runePriceUSD: '2' })]
  });
  assert.equal(day.blockRewardsRune, -5e-8);
  for (const blockRewards of ['--5', '1.5', 'not-a-number']) {
    await assert.rejects(fetchFinancialLiveTotals(from, from + 300, {
      getJson: async () => ({ intervals: [{ startTime: from, endTime: from + 300,
        totalVolume: '1', totalVolumeUSD: '1', earnings: '1', liquidityFees: '1',
        blockRewards, bondingEarnings: '1', runePriceUSD: '2' }] })
    }), /Invalid live earnings blockRewards/);
  }
});

test('Long history paginates beyond the 400-day cap without count/from/to overconstraint', async () => {
  const calls = [];
  const rows = await fetchFinancialHistory('earnings', { from, to: from + 401 * DAY,
    getJson: async (url) => {
      const u = new URL(url, 'https://provider.invalid'); calls.push(u);
      const start = Number(u.searchParams.get('from'));
      assert.equal(u.searchParams.has('to'), false);
      const count = Number(u.searchParams.get('count'));
      return { intervals: Array.from({ length: count }, (_, i) => ({ startTime: String(start + i * DAY), endTime: String(start + (i + 1) * DAY), pools: [1, 2], earnings: '1' })) };
    }
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].searchParams.get('count'), '400');
  assert.equal(calls[1].searchParams.get('count'), '1');
  assert.equal(rows.length, 401);
  assert.equal(rows[400].startTime, String(from + DAY * 400));
  assert.equal('pools' in rows[0], false);
});

test('Ignored history pagination is rejected and empty source days stay absent', async () => {
  await assert.rejects(fetchFinancialHistory('swaps', { from, to: from + DAY, getJson: async () => ({ intervals: [interval(20)] }) }), /wrong date range/);
  assert.deepEqual(await fetchFinancialHistory('swaps', { from, to: from + DAY, getJson: async () => ({ intervals: [] }) }), []);
});

test('Historical bond decoder sums only active nodes and keeps base-unit precision', () => {
  assert.deepEqual(decodeActiveBond(nodeResponse([
    { bond: '9007199254740993' }, { bond: '7' }, { status: 'Standby', bond: '50000000000000000' }
  ]), 100), { activeBondE8: '9007199254741000', activeNodes: 2 });
  assert.throws(() => decodeActiveBond(nodeResponse([{ bond: '10', since: 101 }]), 100), /newer/);
  assert.throws(() => decodeActiveBond(nodeResponse([{ bond: null }]), 100), /missing/);
  assert.throws(() => decodeActiveBond(nodeResponse([{ status: 'Standby', bond: '10' }]), 100), /unavailable/);
});

test('Bond snapshot resolves a same-day block and validates RPC height before using its bond', async () => {
  const calls = [];
  const getJson = async (url) => {
    calls.push(new URL(url, 'https://provider.invalid'));
    if (url.includes('/actions?')) return { actions: [{ height: '100', date: String(BigInt(from + DAY - 2) * 1_000_000_000n) }] };
    return { result: { response: { code: 0, height: '100', value: nodeResponse([{ bond: '500000000' }]) } } };
  };
  const bond = await fetchFinancialBondDay(from, { getJson });
  assert.equal(bond.activeBondE8, '500000000');
  assert.equal(bond.timestamp, from + DAY - 2);
  assert.equal(calls[0].searchParams.get('timestamp'), String(from + DAY));
  assert.equal(calls[1].searchParams.get('height'), '100');
  assert.equal(calls[1].searchParams.get('path'), '"/types.Query/Nodes"');
  await assert.rejects(fetchFinancialBondDay(from, { getJson: async (url) => {
    const data = await getJson(url);
    if (data.result) data.result.response.height = '101';
    return data;
  } }), /requested historical block/);
});

test('A stale action block from a different day cannot populate a daily APR', async () => {
  await assert.rejects(fetchFinancialBondDay(from, { getJson: async () => ({ actions: [{ height: '100', date: String(BigInt(from - 2) * 1_000_000_000n) }] }) }), /closing-day block/);
});

test('Live bond queries stop at the matching intraday cutoff rather than the end of today', async () => {
  const cutoff = from + 6 * 3600;
  const bond = await fetchFinancialBondDay(from, { to: cutoff, getJson: async (url) => {
    const u = new URL(url, 'https://provider.invalid');
    if (u.pathname.endsWith('/actions')) {
      assert.equal(u.searchParams.get('timestamp'), String(cutoff));
      return { actions: [{ height: '100', date: String(BigInt(cutoff - 2) * 1_000_000_000n) }] };
    }
    assert.equal(u.searchParams.get('height'), '100');
    return { result: { response: { code: 0, height: '100', value: nodeResponse([{ bond: '500000000' }]) } } };
  } });
  assert.equal(bond.timestamp, cutoff - 2);
});

test('A no-action day gets a closing balance only after adjacent block times prove the boundary', async () => {
  const to = from + DAY;
  const getJson = async (url) => {
    const u = new URL(url, 'https://provider.invalid');
    if (u.pathname.endsWith('/actions')) return { actions: [{ height: '1', date: String(BigInt(from - DAY) * 1_000_000_000n) }] };
    if (u.pathname.endsWith('/blockchain')) {
      const first = Number(u.searchParams.get('minHeight'));
      return { result: { block_metas: [first + 1, first].map((height) => ({ header: {
        height: String(height), time: new Date((from - DAY + (height - 1) * 6) * 1000).toISOString()
      } })) } };
    }
    return { result: { response: { code: 0, height: u.searchParams.get('height'), value: nodeResponse([{ bond: '10000000000' }]) } } };
  };
  const head = { height: 40001, timestamp: from - DAY + 40000 * 6 };
  const boundary = await findFinancialClosingBlock(to, { height: 1, timestamp: from - DAY }, { getJson, head });
  assert.equal(boundary.height, 28800);
  assert.equal(boundary.timestamp, to - 6);
  const bond = await fetchFinancialBondDay(from, { getJson, head });
  assert.equal(bond.height, boundary.height);
  assert.equal(bond.blockTimeVerified, true);
  assert.equal(dailyBondingApr('0', bond.activeBondE8), 0);
});

test('Block-time lookup rejects an archive returning the wrong block heights', async () => {
  await assert.rejects(findFinancialClosingBlock(from + DAY,
    { height: 1, timestamp: from - DAY }, {
      head: { height: 100000, timestamp: from + 2 * DAY },
      getJson: async () => ({ result: { block_metas: [{ header: { height: '2', time: '2026-08-01T00:00:00Z' } }] } })
    }), /Invalid historical block-time response/);
});

test('Dev data cache reuses history, excludes unindexed buckets, and serves stale data after failure', async () => {
  let clock = Date.parse('2026-09-10T06:00:00Z');
  const initial = clock;
  let fail = false;
  let calls = 0;
  const service = createFinancialsService({ now: () => clock, requestSpacingMs: 0,
    fetchImpl: async (url) => {
      calls++;
      if (fail) return new Response('{}', { status: 503 });
      if (url.endsWith('/health')) return Response.json({ inSync: true, lastAggregated: { timestamp: initial / 1000, height: 100 } });
      if (url.includes('/actions?')) return Response.json({ actions: [] });
      const params = new URL(url, 'https://provider.invalid').searchParams;
      const start = Number(params.get('from'));
      return Response.json({ intervals: Array.from({ length: Number(params.get('count')) }, (_, i) => ({
        startTime: String(start + i * DAY), endTime: String(start + (i + 1) * DAY),
        totalVolume: '100000000', totalVolumeUSD: '200', earnings: '100000000', runePriceUSD: '2'
      })) });
    }
  });
  try {
    const data = await service.getHistory();
    assert.equal(data.points.length, 30);
    assert.equal(data.points[0].incomeUsd, 2);
    const second = await service.getHistory();
    assert.equal(second.points[0].volumeUsd, 2);
    assert.ok(calls < 15, 'concurrent read must not repeat provider history calls');
    clock += 6 * 60_000; fail = true;
    const stale = await service.getHistory();
    assert.equal(stale.stale, true);
    assert.equal(stale.points[0].volumeUsd, 2);
    assert.match(stale.error, /503/);
  } finally { await service.stop(); }
});

test('Live service refreshes at bucket boundaries, coalesces tabs, survives outages, and drops yesterday partials', async () => {
  let clock = Date.parse('2026-09-10T00:10:20Z');
  let fail = false;
  let liveCalls = 0;
  let indexLag = 0;
  const service = createFinancialsService({ now: () => clock, requestSpacingMs: 0,
    fetchImpl: async (url) => {
      if (fail) return new Response('{}', { status: 503 });
      if (url.endsWith('/health')) return Response.json({ inSync: true, lastAggregated: { timestamp: clock / 1000 - indexLag, height: 100000 } });
      if (url.includes('/actions?')) return Response.json({ actions: [] });
      const params = new URL(url, 'https://provider.invalid').searchParams;
      const step = params.get('interval') === '5min' ? 300 : DAY;
      if (step === 300) liveCalls++;
      const start = Number(params.get('from'));
      return Response.json({ intervals: Array.from({ length: Number(params.get('count')) }, (_, i) => ({
        startTime: String(start + i * step), endTime: String(start + (i + 1) * step),
        totalVolume: '100000000', totalVolumeUSD: '200', earnings: '100000000',
        liquidityFees: '60000000', blockRewards: '40000000', bondingEarnings: '50000000', runePriceUSD: '2'
      })) });
    }
  });
  try {
    const [first, concurrent] = await Promise.all([service.getHistory(), service.getHistory()]);
    assert.equal(first.points.length, 30);
    assert.equal(first.points.at(-1).incomeUsd, 4);
    assert.equal(concurrent.points.at(-1).incomeUsd, 4);
    assert.equal(first.live.through, '2026-09-10T00:10:00.000Z');
    assert.equal(liveCalls, 2);
    clock += 35_000;
    await service.getHistory();
    assert.equal(liveCalls, 2, 'same five-minute cutoff should reuse totals');
    clock = Date.parse('2026-09-10T00:15:20Z');
    indexLag = 3 * 60;
    const delayedIndex = await service.getHistory();
    assert.equal(delayedIndex.live.through, '2026-09-10T00:10:00.000Z');
    assert.equal(liveCalls, 2, 'unindexed five-minute bucket must not be included');
    indexLag = 0; clock += 35_000;
    const next = await service.getHistory();
    assert.equal(next.points.at(-1).incomeUsd, 6);
    assert.equal(liveCalls, 4);
    fail = true; clock += 35_000;
    const stale = await service.getHistory();
    assert.equal(stale.points.at(-1).incomeUsd, 6);
    assert.equal(stale.live.stale, true);
    assert.match(stale.live.error, /503/);
    clock = Date.parse('2026-09-11T00:01:00Z');
    const rollover = await service.getHistory();
    assert.equal(rollover.points.at(-1).day, '2026-09-11');
    assert.equal(rollover.points.at(-1).incomeUsd, null);
    assert.equal(rollover.points.find((point) => point.day === '2026-09-10').incomeUsd, null);
    fail = false; clock += 35_000;
    const recovered = await service.getHistory();
    assert.equal(recovered.live.stale, false);
    assert.equal(recovered.points.at(-1).incomeUsd, null, 'first five-minute bucket has not completed');
    assert.equal(recovered.points.find((point) => point.day === '2026-09-10').incomeUsd, 2, 'yesterday is replaced with completed daily history');
  } finally { await service.stop(); }
});

test('Shared live 5min bucket store fetches delta count=1 ticks and propagates swapCount into daily points', async () => {
  let clock = Date.parse('2026-09-10T00:10:25Z');
  const fiveMinCalls = [];
  const liveBuckets = createFinancialLiveBucketStore();
  const service = createFinancialsService({
    now: () => clock,
    requestSpacingMs: 0,
    liveBuckets,
    fetchImpl: async (url) => {
      if (url.endsWith('/health')) return Response.json({ inSync: true, lastAggregated: { timestamp: clock / 1000, height: 100000 } });
      if (url.includes('/actions?')) return Response.json({ actions: [] });
      const params = new URL(url, 'https://provider.invalid').searchParams;
      const step = params.get('interval') === '5min' ? 300 : DAY;
      if (step === 300) fiveMinCalls.push({ path: new URL(url, 'https://provider.invalid').pathname, from: Number(params.get('from')), count: Number(params.get('count')) });
      const start = Number(params.get('from'));
      return Response.json({ intervals: Array.from({ length: Number(params.get('count')) }, (_, i) => ({
        startTime: String(start + i * step), endTime: String(start + (i + 1) * step),
        totalVolume: '100000000', totalVolumeUSD: '200', totalCount: '7',
        earnings: '100000000', liquidityFees: '60000000', blockRewards: '40000000', bondingEarnings: '50000000', runePriceUSD: '2'
      })) });
    }
  });
  try {
    const first = await service.getHistory();
    assert.equal(first.points[0].swapCount, 7);
    assert.equal(first.points.at(-1).swapCount, 14, 'two 5min buckets * 7 swaps');
    assert.deepEqual(fiveMinCalls.map(c => c.count), [2, 2]);
    clock = Date.parse('2026-09-10T00:15:25Z');
    const next = await service.getHistory();
    assert.equal(next.points.at(-1).swapCount, 21, 'third 5min bucket summed onto cached prefix');
    assert.deepEqual(fiveMinCalls.slice(2).map(c => c.count), [1, 1], 'second tick fetches count=1 delta only');
    const completed = await service.getCompletedEarnings();
    assert.equal(completed.schema, 'financials-daily-earnings:v1');
    assert.equal(completed.days['2026-09-09']?.liquidityFees, '60000000');
    assert.equal(completed.days['2026-09-09']?.blockRewards, '40000000');
  } finally { await service.stop(); }
});

test('shouldRefreshCompletedFinancialDay gates yesterday at 15m/6h and today-2d at 24h', () => {
  const windowTo = daySeconds('2026-09-10');
  const yesterday = windowTo - DAY;
  const twoDaysAgo = windowTo - 2 * DAY;
  const older = windowTo - 3 * DAY;

  const earlyUtc = Date.parse('2026-09-10T00:30:00Z');
  assert.equal(shouldRefreshCompletedFinancialDay(yesterday, { fetchedAt: earlyUtc - 10 * 60_000 }, windowTo, earlyUtc), false);
  assert.equal(shouldRefreshCompletedFinancialDay(yesterday, { fetchedAt: earlyUtc - 16 * 60_000 }, windowTo, earlyUtc), true);

  const midDayUtc = Date.parse('2026-09-10T12:00:00Z');
  assert.equal(shouldRefreshCompletedFinancialDay(yesterday, { fetchedAt: midDayUtc - 2 * 3600_000 }, windowTo, midDayUtc), false);
  assert.equal(shouldRefreshCompletedFinancialDay(yesterday, { fetchedAt: midDayUtc - 6 * 3600_000 }, windowTo, midDayUtc), true);
  assert.equal(shouldRefreshCompletedFinancialDay(twoDaysAgo, { fetchedAt: midDayUtc - 12 * 3600_000 }, windowTo, midDayUtc), false);
  assert.equal(shouldRefreshCompletedFinancialDay(twoDaysAgo, { fetchedAt: midDayUtc - 24 * 3600_000 }, windowTo, midDayUtc), true);
  assert.equal(shouldRefreshCompletedFinancialDay(older, { fetchedAt: midDayUtc - 48 * 3600_000 }, windowTo, midDayUtc), false);
});

test('fetchFinancialBondDay uses local readClosingBlock with zero Midgard /actions calls and falls back cleanly', async () => {
  const routes = [];
  const encodedNodes = nodeResponse([{ status: 'Active', bond: '50000000000', since: 100 }]);
  const getJson = async (route, opts) => {
    routes.push(`${opts?.service || 'midgard'}:${route}`);
    if (opts?.service === 'rpc') {
      const height = new URL(route, 'https://rpc.invalid').searchParams.get('height');
      return { result: { response: { code: 0, height, value: encodedNodes } } };
    }
    if (route.includes('/actions?')) return { actions: [{ height: '2000', date: String((from + DAY - 1) * 1e9) }] };
    throw new Error(`Unexpected route ${route}`);
  };
  const viaLocal = await fetchFinancialBondDay(from, {
    getJson,
    readClosingBlock: async () => ({ height: 1500, timestamp: from + DAY - 2, blockTimeVerified: true })
  });
  assert.equal(viaLocal.height, 1500);
  assert.equal(viaLocal.activeBondE8, '50000000000');
  assert.equal(routes.filter(r => r.includes('/actions')).length, 0, 'no Midgard /actions call when ledger proves closing block');

  const viaFallback = await fetchFinancialBondDay(from, {
    getJson,
    readClosingBlock: async () => null
  });
  assert.equal(viaFallback.height, 2000);
  assert.equal(viaFallback.activeBondE8, '50000000000');
  assert.equal(routes.filter(r => r.includes('/actions')).length, 1, 'falls back to Midgard /actions when ledger returns null');
});

test('Financials service uses readLiveBond for today and persists archiveFloor across restart', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'financial-archive-'));
  const clock = Date.parse('2026-09-10T00:15:25Z');
  let actionsCalls = 0;
  let rpcCalls = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/health')) return Response.json({ inSync: true, lastAggregated: { timestamp: clock / 1000, height: 100000 } });
    if (url.includes('/actions?')) { actionsCalls++; return Response.json({ actions: [] }); }
    if (url.includes('abci_query')) { rpcCalls++; return Response.json({ result: { response: { code: 0, value: nodeResponse([]) } } }); }
    const params = new URL(url, 'https://provider.invalid').searchParams;
    const step = params.get('interval') === '5min' ? 300 : DAY;
    const start = Number(params.get('from'));
    return Response.json({ intervals: Array.from({ length: Number(params.get('count')) }, (_, i) => ({
      startTime: String(start + i * step), endTime: String(start + (i + 1) * step),
      totalVolume: '100000000', totalVolumeUSD: '200', earnings: '100000000',
      liquidityFees: '60000000', blockRewards: '40000000', bondingEarnings: '50000000', runePriceUSD: '2'
    })) });
  };
  let service = createFinancialsService({
    cacheDir,
    now: () => clock,
    requestSpacingMs: 0,
    fetchImpl,
    readLiveBond: async () => ({
      activeBondE8: '100000000000',
      activeNodes: 100,
      height: 100000,
      timestamp: Math.floor(clock / 1000),
      blockTimeVerified: false,
      source: 'thornode-core:nodes',
      fetchedAt: new Date(clock).toISOString()
    })
  });
  try {
    await service.refreshLive();
    await new Promise(resolve => setImmediate(resolve));
    const first = await service.getSnapshot('30d');
    assert.ok(first.points.at(-1).bondingApr > 0, 'live today APR computed from readLiveBond');
    assert.equal(actionsCalls, 0, 'readLiveBond avoids Midgard /actions for live bond');
    assert.equal(rpcCalls, 0, 'readLiveBond avoids RPC abci_query for live bond');
    await service.stop();

    service = createFinancialsService({
      cacheDir,
      now: () => clock,
      requestSpacingMs: 0,
      fetchImpl,
      readLiveBond: async () => null
    });
    const restored = await service.getSnapshot('30d');
    assert.equal(restored.points.length, 30);
  } finally {
    await service.stop();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('fetchFinancialBondDay skips Midgard /actions when day cutoff precedes readArchiveFloor', async () => {
  let midgardCalls = 0;
  let rpcCalls = 0;
  const encodedNodes = nodeResponse([{ status: 'Active', bond: '50000000000', since: 100 }]);
  const getJson = async (route, opts) => {
    if (opts?.service === 'rpc') {
      rpcCalls++;
      const height = new URL(route, 'https://rpc.invalid').searchParams.get('height');
      return { result: { response: { code: 0, height, value: encodedNodes } } };
    }
    midgardCalls++;
    return { actions: [{ height: '2000', date: String((from + DAY - 1) * 1e9) }] };
  };

  await assert.rejects(
    () => fetchFinancialBondDay(from, {
      getJson,
      readClosingBlock: async () => null,
      readArchiveFloor: async () => ({ earliestBlockTimeMs: (from + DAY) * 1000 })
    }),
    (error) => Boolean(error?.archiveUnavailable)
  );
  assert.equal(midgardCalls, 0, 'pre-archive day must not call Midgard /actions');
  assert.equal(rpcCalls, 0);

  // Cutoff newer than earliestBlockTimeMs proceeds normally.
  const bond = await fetchFinancialBondDay(from, {
    getJson,
    readClosingBlock: async () => null,
    readArchiveFloor: async () => ({ earliestBlockTimeMs: (from + DAY - 1) * 1000 })
  });
  assert.equal(bond.height, 2000);
  assert.equal(midgardCalls, 1);
  assert.equal(rpcCalls, 1);
});

test('Financials bond backfill respects RPC archive floor, preserves cached bonds, and serializes aborting Midgard anchors', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'financial-archive-floor-'));
  let clock = Date.parse('2026-09-10T12:00:00Z');
  const cachedDay = '2026-08-12';
  const floorCutoffMs = Date.parse('2026-09-09T02:00:00Z');
  let archiveFloorMs = floorCutoffMs;
  let actionCalls = 0;
  let inFlightActions = 0;
  let maxInFlightActions = 0;
  let abortActions = false;

  const requestJson = async (route, { service = 'midgard' } = {}) => {
    if (route === '/health') return { inSync: true, lastAggregated: { timestamp: clock / 1000, height: 28000000 } };
    if (route.startsWith('/actions?')) {
      actionCalls++;
      inFlightActions++;
      maxInFlightActions = Math.max(maxInFlightActions, inFlightActions);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlightActions--;
      if (abortActions) {
        const error = new Error('This operation was aborted');
        error.name = 'AbortError';
        throw error;
      }
      const cutoff = Number(new URL(route, 'https://provider.invalid').searchParams.get('timestamp'));
      return { actions: [{ height: '27000000', date: String(BigInt(cutoff - 2) * 1_000_000_000n) }] };
    }
    if (service === 'rpc') {
      const height = new URL(route, 'https://rpc.invalid').searchParams.get('height');
      return { result: { response: { code: 0, height, value: nodeResponse([{ status: 'Active', bond: '50000000000', since: 100 }]) } } };
    }
    const params = new URL(route, 'https://provider.invalid').searchParams;
    const start = Number(params.get('from'));
    return {
      intervals: Array.from({ length: Number(params.get('count')) }, (_, i) => ({
        startTime: String(start + i * DAY),
        endTime: String(start + (i + 1) * DAY),
        totalVolume: '100000000',
        totalVolumeUSD: '200',
        earnings: '100000000',
        bondingEarnings: '50000000',
        runePriceUSD: '2'
      }))
    };
  };

  // Pre-seed one cached bond day older than the live RPC floor to verify it is preserved.
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(cacheDir, 'history-v1.json'), JSON.stringify({
    version: 1,
    swaps: {},
    earnings: {},
    bonds: {
      [cachedDay]: {
        activeBondE8: '90000000000',
        activeNodes: 95,
        height: 25000000,
        timestamp: daySeconds(cachedDay) + DAY - 5,
        source: 'liquify-rpc:types.Query/Nodes',
        fetchedAt: '2026-08-13T00:05:00Z'
      }
    }
  }));

  const service = createFinancialsService({
    cacheDir,
    now: () => clock,
    requestSpacingMs: 0,
    rpcConcurrency: 6,
    requestJson,
    readArchiveFloor: async () => (archiveFloorMs ? { earliestBlockTimeMs: archiveFloorMs } : null)
  });

  try {
    // Only 2026-09-09 has cutoff (2026-09-10T00:00Z) > floor (2026-09-09T02:00Z).
    // All older missing days must be skipped with 0 Midgard calls while cachedDay stays intact.
    await service.refreshHistory('30d');
    await new Promise((resolve) => setTimeout(resolve, 60));
    const snap = await service.getSnapshot('30d');
    assert.equal(actionCalls, 1, 'only the single post-floor day should request a Midgard anchor');
    assert.equal(snap.bonding.pending, 0, 'pre-floor days must not stay pending');
    assert.equal(snap.bonding.archiveFloor, '2026-09-08');
    assert.ok(snap.points.find((p) => p.day === cachedDay)?.bondingApr > 0, 'cached older bond day must remain intact');

    // Now simulate RPC archive floor unavailable + Midgard anchor aborting:
    // Midgard anchor calls must stay serialized (concurrency 1) and back off 1h after 1 abort.
    actionCalls = 0;
    archiveFloorMs = null;
    abortActions = true;
    // Trigger re-evaluation on older days by clearing floor via an earlier floor first, then aborting.
    archiveFloorMs = Date.parse('2026-08-01T00:00:00Z');
    await service.refreshHistory('30d');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(maxInFlightActions, 1, 'Midgard archive anchor calls must never overlap');
    assert.equal(actionCalls, 1, 'first abort must pause further Midgard anchor calls instead of fanning out 6 aborts');

    // 5 minutes later (within 1h abort backoff), no additional Midgard anchor should fire.
    clock += 5 * 60_000;
    await service.refreshHistory('30d');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(actionCalls, 1, 'abort backoff must hold across 5m refreshes for 1h');

    // Once the live archive floor advances past all remaining uncached days,
    // stale bonding.error clears without requiring another bond fetch.
    const beforePrune = await service.getSnapshot('30d');
    assert.match(beforePrune.bonding.error, /cooling down|aborted/i);
    archiveFloorMs = floorCutoffMs;
    await service.refreshHistory('30d');
    const afterPrune = await service.getSnapshot('30d');
    assert.equal(afterPrune.bonding.pending, 0);
    assert.equal(afterPrune.bonding.error, '');
  } finally {
    await service.stop();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('total bond seed, bond module decoder, and financials service stitch 2021+ seed into live on-chain bond module balance', async () => {
  const seed = loadTotalBondSeed();
  assert.equal(seed.firstDay, '2021-04-13');
  assert.equal(seed.lastDay, '2026-11-29');
  assert.equal(Object.keys(seed.days).length, 2057);
  assert.equal(seed.days['2026-11-29'], '9894472932771730');

  assert.equal(
    decodeBondModuleRuneE8({ coins: [{ denom: 'btc/btc', amount: '10' }, { denom: 'rune', amount: '9921649018000000' }] }),
    '9921649018000000'
  );
  assert.throws(() => decodeBondModuleRuneE8({ coins: [] }), /unavailable/i);

  const fetched = await fetchFinancialTotalBondAtHeight(28900117, {
    getJson: async (route, opts) => {
      assert.equal(route, '/thorchain/balance/module/bond?height=28900117');
      assert.equal(opts.service, 'thornode');
      return { coins: [{ denom: 'rune', amount: '9921649018000000' }] };
    }
  });
  assert.equal(fetched.totalBondE8, '9921649018000000');
  assert.equal(fetched.height, 28900117);

  // Service stitches seed (<= 2026-11-29) + post-seed on-chain height (2026-11-30) + live today (2026-12-01)
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'financials-total-bond-'));
  const clock = Date.parse('2026-12-01T12:00:00Z');
  const dayNov29 = daySeconds('2026-11-29');
  const dayNov30 = daySeconds('2026-11-30');
  const dayDec01 = daySeconds('2026-12-01');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(cacheDir, 'history-v1.json'), JSON.stringify({
    version: 1,
    swaps: {
      [dayNov29]: { row: { startTime: String(dayNov29), endTime: String(dayNov30), totalVolume: '100', totalVolumeUSD: '100' }, fetchedAt: clock },
      [dayNov30]: { row: { startTime: String(dayNov30), endTime: String(dayDec01), totalVolume: '100', totalVolumeUSD: '100' }, fetchedAt: clock }
    },
    earnings: {
      [dayNov29]: { row: { startTime: String(dayNov29), endTime: String(dayNov30), earnings: '100', liquidityFees: '50', blockRewards: '50', bondingEarnings: '40', runePriceUSD: '0.50' }, fetchedAt: clock },
      [dayNov30]: { row: { startTime: String(dayNov30), endTime: String(dayDec01), earnings: '100', liquidityFees: '50', blockRewards: '50', bondingEarnings: '40', runePriceUSD: '0.55' }, fetchedAt: clock }
    },
    bonds: {
      '2026-11-29': { activeBondE8: '8772003400000000', activeNodes: 95, height: 28886462, timestamp: dayNov30 - 3 },
      '2026-11-30': { activeBondE8: '8772003300000000', activeNodes: 95, height: 28900117, timestamp: dayDec01 - 3 }
    }
  }));

  const queriedHeights = [];
  const service = createFinancialsService({
    cacheDir,
    now: () => clock,
    requestSpacingMs: 0,
    totalBondSeed: { firstDay: '2026-11-29', lastDay: '2026-11-29', days: { '2026-11-29': '9894472932771730' } },
    readTotalBondAtHeight: async (height) => {
      queriedHeights.push(height);
      return { totalBondE8: '9921649018000000', height, source: 'thorchain-api:balance/module/bond' };
    },
    readLiveBond: async () => ({ activeBondE8: '8750000000000000', activeNodes: 95, fetchedAt: new Date(clock).toISOString() }),
    readLiveTotalBond: async () => ({ totalBondE8: '10010000000000000', source: 'thorchain-api:balance/module/bond' }),
    readWsLive: async () => ({
      from: dayDec01,
      through: dayDec01 + 3600,
      headSec: dayDec01 + 3600,
      throughHeight: 28905000,
      swaps: { totalVolume: '100', totalVolumeUSD: '100' },
      earnings: { earnings: '100', liquidityFees: '50', blockRewards: '50', bondingEarnings: '40', runePriceUSD: '0.56' }
    }),
    requestJson: async (route) => {
      if (route === '/health') return { inSync: true, lastAggregated: { height: 28905000, timestamp: dayDec01 + 3600 } };
      return { intervals: [] };
    }
  });

  try {
    await service.refreshHistory('30d');
    await service.refreshLive();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const snap = await service.getSnapshot('30d');
    assert.deepEqual(queriedHeights, [28900117], 'only post-seed day 2026-11-30 should query bond module height');
    const p29 = snap.points.find((p) => p.day === '2026-11-29');
    const p30 = snap.points.find((p) => p.day === '2026-11-30');
    const p01 = snap.points.find((p) => p.day === '2026-12-01');
    assert.ok(Math.abs(p29.totalBondRune - 98_944_729.3277173) < 0.01);
    assert.ok(Math.abs(p29.activeBondRune - 87_720_034) < 0.01);
    assert.ok(Math.abs(p30.totalBondRune - 99_216_490.18) < 0.01);
    assert.ok(Math.abs(p01.totalBondRune - 100_100_000) < 0.01);
    assert.ok(Math.abs(p01.activeBondRune - 87_500_000) < 0.01);
  } finally {
    await service.stop();
    await rm(cacheDir, { recursive: true, force: true });
  }
});
