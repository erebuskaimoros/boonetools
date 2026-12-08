import assert from 'node:assert/strict';
import test from 'node:test';
import { financialChainFlowStoredState, readFinancialChainFlows, refreshFinancialChainFlowDays } from '../src/shared/financials-chain-flows.js';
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
  const db = client({ startedAt: new Date((from - 30 * 86400) * 1000).toISOString(), calls, zones: ['America/New_York'] });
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
