import assert from 'node:assert/strict';
import test from 'node:test';
import {
  financialChainFlowStoredState,
  readFinancialChainFlows,
  readFinancialPeriodChainFlows,
  refreshFinancialChainFlowDays
} from '../src/shared/financials-chain-flows.js';
import { buildChainFlows, foldSmallChains, mergeChainFlowPayloads } from '../../shared/financials/chain-flows.js';
import { handleFinancials } from '../src/handlers/financials.js';

const day = '2026-10-12', from = Date.parse(`${day}T00:00:00Z`) / 1000, to = from + 86400;
const now = (to + 3 * 86400) * 1000;
const e8 = rune => String(BigInt(rune) * 100_000_000n);

function client({ startedAt, rows = [], intraday = null, daily = null, calls = [], stored = new Map(), zones = [], noStore = false } = {}) {
  return { stored, query: async (sql, args) => {
    calls.push({ sql, args });
    if (sql.includes('from financials_swap_ledger')) return { rows: [{ started_at: startedAt }] };
    if (sql.includes('from financials_swap_candidates')) return { rows };
    if (sql.includes('pool_analysis_intraday_snapshots')) return { rows: [{ price: intraday }] };
    if (sql.includes('pool_analysis_daily')) return { rows: [{ price: daily }] };
    if (sql.includes('from financials_day_rankings')) return { rows: zones.map(time_zone => ({ time_zone })) };
    if (sql.includes('financials_chain_flow_days')) {
      if (noStore) throw new Error('relation "financials_chain_flow_days" does not exist');
      if (sql.startsWith('insert')) {
        stored.set(`${args[0]}|${args[1]}`, { payload_json: JSON.parse(args[4]), computed_at: args[5], window_start: args[2], window_end: args[3] });
        return { rows: [] };
      }
      if (sql.includes('computed_at < window_end')) return { rows: [...stored.entries()]
        .filter(([, row]) => Date.parse(row.computed_at) < Date.parse(row.window_end) + 86400_000
          && Date.parse(row.computed_at) < Date.parse(args[0]) - 3600_000)
        .map(([key]) => ({ day: key.split('|')[0], time_zone: key.split('|')[1] })) };
      if (sql.includes('day between')) return { rows: [...stored.entries()]
        .filter(([key]) => key.endsWith('|UTC') && key.split('|')[0] >= args[0] && key.split('|')[0] <= args[1])
        .map(([key]) => ({ day: key.split('|')[0] })) };
      if (sql.includes('day = any')) return { rows: (args[0] || [])
        .map(target => ({ target, row: stored.get(`${target}|UTC`) }))
        .filter(({ row }) => Boolean(row))
        .map(({ target, row }) => ({ day: target, ...row })) };
      const row = stored.get(`${args[0]}|${args[1]}`);
      return { rows: row && row.window_start === args[2] && row.window_end === args[3] ? [row] : [] };
    }
    throw new Error(`unexpected query: ${sql}`);
  } };
}
const scans = calls => calls.filter(call => call.sql.includes('from financials_swap_candidates')).length;

test('chain flows read one grouped ledger query for the exact window and price it', async () => {
  const calls = [];
  const result = await readFinancialChainFlows(day, { now: () => now, cache: false, client: client({
    startedAt: new Date((from - 86400) * 1000).toISOString(), intraday: '0.5', calls,
    rows: [
      { input_asset: 'BTC.BTC', output_asset: 'ETH.ETH', swaps: 3, rune_e8: e8(100) },
      { input_asset: 'ETH~ETH', output_asset: 'BTC-BTC', swaps: 2, rune_e8: e8(40) },
      { input_asset: 'BTC.BTC', output_asset: '', swaps: 1, rune_e8: e8(7) }
    ] }) });
  assert.equal(result.availability, 'tracked');
  assert.equal(result.partial, false);
  assert.equal(result.windowFrom, new Date(from * 1000).toISOString());
  assert.equal(result.windowTo, new Date(to * 1000).toISOString());
  assert.equal(result.totalRune, 140);
  assert.equal(result.totalUsd, 70);
  assert.equal(result.flows.find(flow => flow.from === 'BTC' && flow.to === 'ETH').usd, 50);
  assert.equal(result.flows.find(flow => flow.from === 'ETH' && flow.to === 'BTC').rune, 40);
  assert.equal(result.unattributed.swaps, 1);
  const ledger = calls.filter(call => call.sql.includes('from financials_swap_candidates'));
  assert.equal(ledger.length, 1);
  assert.deepEqual(ledger[0].args, [new Date(from * 1000).toISOString(), new Date(to * 1000).toISOString()]);
});

test('days before the ledger started report when tracking began and never scan swaps', async () => {
  const calls = [];
  const startedAt = new Date((from + 3600) * 1000).toISOString();
  const result = await readFinancialChainFlows(day, { now: () => now, cache: false, client: client({ startedAt, calls }) });
  assert.equal(result.availability, 'before-tracking');
  assert.equal(result.trackingSince, startedAt);
  assert.deepEqual(result.flows, []);
  assert.equal(calls.some(call => call.sql.includes('from financials_swap_candidates')), false);
});

test('a missing intraday price falls back to daily, then to RUNE-only flows', async () => {
  const startedAt = new Date((from - 86400) * 1000).toISOString();
  const rows = [{ input_asset: 'BTC.BTC', output_asset: 'ETH.ETH', swaps: 1, rune_e8: e8(10) }];
  const daily = await readFinancialChainFlows(day, { now: () => now, cache: false, client: client({ startedAt, rows, daily: '2' }) });
  assert.equal(daily.totalUsd, 20);
  const none = await readFinancialChainFlows(day, { now: () => now, cache: false, client: client({ startedAt, rows }) });
  assert.equal(none.totalUsd, null);
  assert.equal(none.totalRune, 10);
});

test('an open local day is marked partial and repeat reads reuse the cached result', async () => {
  const calls = [];
  const db = client({ startedAt: new Date((from - 86400) * 1000).toISOString(), calls });
  const midday = (from + 43200) * 1000;
  const first = await readFinancialChainFlows(day, { now: () => midday, client: db });
  await readFinancialChainFlows(day, { now: () => midday + 1000, client: db });
  assert.equal(first.partial, true);
  assert.equal(calls.filter(call => call.sql.includes('from financials_swap_candidates')).length, 1);
});

test('the day endpoint serves chain flows as a view and rejects unknown views', async () => {
  let asked;
  const ok = await handleFinancials({}, new URL(`https://example.test/financials?day=${day}&view=chain-flows&timeZone=America/New_York`), {
    now: () => now, readChainFlows: async (value, options) => { asked = [value, options.timeZone]; return { availability: 'tracked' }; },
    readDay: () => { throw new Error('must not read the day detail'); } });
  assert.equal(ok.status, 200);
  assert.deepEqual(asked, [day, 'America/New_York']);
  assert.deepEqual(ok.body, { availability: 'tracked' });
  const bad = await handleFinancials({}, new URL(`https://example.test/financials?day=${day}&view=nope`), { now: () => now,
    readChainFlows: () => { throw new Error('must not read'); }, readDay: () => { throw new Error('must not read'); } });
  assert.equal(bad.status, 400);
});

test('a closed day is computed once, stored, and then served without rescanning swaps', async () => {
  const calls = [];
  const db = client({ startedAt: new Date((from - 86400) * 1000).toISOString(), intraday: '1', calls,
    rows: [{ input_asset: 'BTC.BTC', output_asset: 'ETH.ETH', swaps: 1, rune_e8: e8(10) }] });
  const first = await readFinancialChainFlows(day, { now: () => now, client: db });
  assert.equal(first.stored, true);
  assert.equal(first.final, true);
  assert.equal(db.stored.size, 1);
  const again = await readFinancialChainFlows(day, { now: () => now + 30 * 86400_000, client: db });
  assert.equal(again.totalRune, 10);
  assert.equal(again.final, true);
  assert.equal(scans(calls), 1);
});

test('a day stored soon after close is refreshed hourly until it is a day old, then frozen', async () => {
  const closeMs = to * 1000;
  assert.deepEqual(financialChainFlowStoredState(new Date(closeMs + 60_000), to, closeMs + 30 * 60_000), { usable: true, final: false });
  assert.deepEqual(financialChainFlowStoredState(new Date(closeMs + 60_000), to, closeMs + 2 * 3600_000), { usable: false, final: false });
  assert.deepEqual(financialChainFlowStoredState(new Date(closeMs + 25 * 3600_000), to, closeMs + 900 * 3600_000), { usable: true, final: true });
  assert.deepEqual(financialChainFlowStoredState(null, to, closeMs), { usable: false, final: false });

  const calls = [];
  const db = client({ startedAt: new Date((from - 86400) * 1000).toISOString(), calls });
  const early = await readFinancialChainFlows(day, { now: () => closeMs + 60_000, client: db });
  assert.equal(early.final, false);
  await readFinancialChainFlows(day, { now: () => closeMs + 20 * 60_000, client: db });
  assert.equal(scans(calls), 1);
  await readFinancialChainFlows(day, { now: () => closeMs + 2 * 3600_000, client: db });
  assert.equal(scans(calls), 2);
});

test('reads still work before the storage table exists and untracked days are never stored', async () => {
  const startedAt = new Date((from - 86400) * 1000).toISOString();
  const missing = await readFinancialChainFlows(day, { now: () => now, client: client({ startedAt, noStore: true,
    rows: [{ input_asset: 'BTC.BTC', output_asset: 'ETH.ETH', swaps: 1, rune_e8: e8(10) }] }) });
  assert.equal(missing.totalRune, 10);
  assert.equal(missing.stored, false);
  const before = client({ startedAt: new Date((to + 86400) * 1000).toISOString() });
  await readFinancialChainFlows(day, { now: () => now, client: before });
  assert.equal(before.stored.size, 0);
});

test('the day-close step stores yesterday for UTC and recently used zones, and finalizes early rows', async () => {
  const calls = [];
  const justClosed = to * 1000 + 5 * 60_000;
  // Ledger starts at 2026-10-11T04:00:00Z so 2026-10-11 NY and 2026-10-12 UTC
  // are covered without extra pre-existing full UTC days to backfill.
  const db = client({ startedAt: new Date((from - 20 * 3600) * 1000).toISOString(), calls, zones: ['America/New_York'] });
  const first = await refreshFinancialChainFlowDays(db, { now: () => justClosed });
  assert.equal(first.computed, 2);
  assert.ok(db.stored.has(`${day}|UTC`));
  assert.ok(db.stored.has('2026-10-11|America/New_York'));
  const idle = await refreshFinancialChainFlowDays(db, { now: () => justClosed + 60_000 });
  assert.equal(idle.computed, 0);
  assert.equal(scans(calls), 2);

  // Three days on, the early UTC row is not final yet, so it is recomputed once.
  const later = justClosed + 3 * 86400_000;
  await refreshFinancialChainFlowDays(db, { now: () => later, limit: 8 });
  assert.equal(financialChainFlowStoredState(db.stored.get(`${day}|UTC`).computed_at, to, later).final, true);
  const settled = scans(calls);
  await refreshFinancialChainFlowDays(db, { now: () => later + 60_000, limit: 8 });
  assert.equal(scans(calls), settled);
});

test('mergeChainFlowPayloads preserves per-day USD valuation across price changes and folding', () => {
  const dayOne = buildChainFlows([
    { inputAsset: 'BTC.BTC', outputAsset: 'ETH.ETH', runeE8: e8(100), swaps: 2 },
    { inputAsset: 'GAIA.ATOM', outputAsset: 'BTC.BTC', runeE8: e8(1), swaps: 1 }
  ], { runePriceUsd: 1 });
  const dayTwo = buildChainFlows([
    { inputAsset: 'BTC.BTC', outputAsset: 'ETH.ETH', runeE8: e8(100), swaps: 3 },
    { inputAsset: 'AVAX.AVAX', outputAsset: 'BTC.BTC', runeE8: e8(1), swaps: 1 }
  ], { runePriceUsd: 4 });
  const merged = mergeChainFlowPayloads([dayOne, dayTwo]);
  assert.equal(merged.totalRune, 202);
  assert.equal(merged.totalUsd, 505); // 101 * $1 + 101 * $4
  assert.equal(merged.swaps, 7);
  assert.ok(Math.abs(merged.runePriceUsd - 505 / 202) < 1e-9);
  const btcToEth = merged.flows.find(flow => flow.from === 'BTC' && flow.to === 'ETH');
  assert.equal(btcToEth.usd, 500);
  const folded = foldSmallChains(merged, { minShare: 0.01, maxChains: 10 });
  assert.equal(folded.totalUsd, 505);
  const other = folded.chains.find(chain => chain.chain === 'OTHER');
  assert.ok(other);
  assert.equal(other.outUsd, 5); // 1 * $1 (GAIA) + 1 * $4 (AVAX)
});

test('multi-grain chain flows serve UTC hour, pre-ledger, partial boundary, and cached weekly/monthly rollups', async () => {
  const ledgerStart = '2026-10-29T12:00:00.000Z';
  const refNow = Date.parse('2026-11-05T15:30:00Z');
  const calls = [];
  const db = client({
    startedAt: ledgerStart,
    intraday: '2',
    calls,
    rows: [{ input_asset: 'BTC.BTC', output_asset: 'ETH.ETH', swaps: 5, rune_e8: e8(50) }]
  });

  // 1. Pre-ledger week never scans candidates
  const pre = await readFinancialPeriodChainFlows('week', '2026-10-19', { now: () => refNow, client: db, cache: false });
  assert.equal(pre.availability, 'before-tracking');
  assert.equal(pre.trackingSince, ledgerStart);
  assert.equal(scans(calls), 0);

  // 2. Tracked UTC hour reads exact 1h window
  const hour = await readFinancialPeriodChainFlows('hour', '2026-11-05T14:00:00Z', { now: () => refNow, client: db, cache: false });
  assert.equal(hour.period, 'hour');
  assert.equal(hour.availability, 'tracked');
  assert.equal(hour.partial, false);
  assert.equal(hour.totalRune, 50);
  assert.equal(hour.totalUsd, 100);
  assert.equal(scans(calls), 1);

  // 3. Boundary week (Mon 2026-10-26..Sun 2026-11-01) discloses partialCoverage from Oct 29 12:00Z
  // and caches closed full days (Oct 30, Oct 31, Nov 1) in financials_chain_flow_days.
  const boundary = await readFinancialPeriodChainFlows('week', '2026-10-29', { now: () => refNow, client: db, cache: false });
  assert.equal(boundary.start, '2026-10-26');
  assert.equal(boundary.endDay, '2026-11-01');
  assert.equal(boundary.availability, 'tracked');
  assert.equal(boundary.partialCoverage, true);
  assert.equal(boundary.coverageFrom, ledgerStart);
  assert.equal(boundary.final, true);
  // 4 slices scanned: Oct 29 partial + Oct 30 + Oct 31 + Nov 1
  assert.equal(boundary.totalRune, 200);
  assert.equal(db.stored.has('2026-10-30|UTC'), true);
  assert.equal(db.stored.has('2026-10-31|UTC'), true);
  assert.equal(db.stored.has('2026-11-01|UTC'), true);
  const scansAfterFirst = scans(calls);
  // Repeat uncached read reuses the 3 stored closed days and only scans the partial Oct 29 slice!
  await readFinancialPeriodChainFlows('week', '2026-10-26', { now: () => refNow, client: db, cache: false });
  assert.equal(scans(calls), scansAfterFirst + 1);
});

test('refreshFinancialChainFlowDays backfills missing closed UTC ledger days within its per-tick limit', async () => {
  const ledgerStart = '2026-10-29T12:00:00.000Z'; // first full UTC day = 2026-10-30
  const refNow = Date.parse('2026-11-05T01:00:00Z'); // yesterday UTC = 2026-11-04 (6 closed days: Oct 30..Nov 4)
  const db = client({ startedAt: ledgerStart, intraday: '1' });
  const first = await refreshFinancialChainFlowDays(db, { now: () => refNow, limit: 4 });
  assert.equal(first.computed, 4);
  const second = await refreshFinancialChainFlowDays(db, { now: () => refNow + 60_000, limit: 4 });
  assert.equal(second.computed, 2);
  const third = await refreshFinancialChainFlowDays(db, { now: () => refNow + 120_000, limit: 4 });
  assert.equal(third.computed, 0);
  for (const d of ['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) {
    assert.ok(db.stored.has(`${d}|UTC`), `expected ${d}|UTC to be backfilled`);
  }
});

test('period endpoint routes chain-flows, rejects invalid params, and sets cache headers on finalized non-day views', async () => {
  const refNow = Date.parse('2026-11-10T12:00:00Z');
  let captured;
  const closed = await handleFinancials({}, new URL('https://example.test/financials?period=month&start=2026-10&view=chain-flows'), {
    now: () => refNow,
    readPeriodChainFlows: async (period, start, opts) => {
      captured = { period, start, timeZone: opts.timeZone };
      return { period, start, availability: 'tracked', partial: false, final: true };
    }
  });
  assert.equal(closed.status, 200);
  assert.deepEqual(captured, { period: 'month', start: '2026-10', timeZone: 'UTC' });
  assert.equal(closed.headers['Cache-Control'], 'public, max-age=300');

  const open = await handleFinancials({}, new URL('https://example.test/financials?period=week&start=2026-11-10&view=chain-flows'), {
    now: () => refNow,
    readPeriodChainFlows: async (period, start) => ({ period, start, availability: 'tracked', partial: true, final: false })
  });
  assert.equal(open.status, 200);
  assert.equal(open.headers['Cache-Control'], 'no-store');

  const badPeriod = await handleFinancials({}, new URL('https://example.test/financials?period=year&start=2026'), { now: () => refNow });
  assert.equal(badPeriod.status, 400);
  const badBucketCombo = await handleFinancials({}, new URL('https://example.test/financials?bucket=hour&period=hour&start=2026-11-10T10:00:00Z'), { now: () => refNow });
  assert.equal(badBucketCombo.status, 400);
});
