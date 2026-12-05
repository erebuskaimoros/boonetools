import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FINANCIAL_DAY_SSE_DEBOUNCE_MS,
  financialDayLiveRefreshDelay,
  financialDayPollDelay,
  shouldRefreshFinancialDayOnModelReady
} from '../src/lib/financials/day-poll.js';

test('completed snapshots stop polling even when excluded pending swaps remain', () => {
  assert.equal(financialDayPollDelay({ loading: false, partial: false, pendingSwaps: 82, finalized: false }), null);
});

test('budget deferrals slow status polling while retaining an active viewer lease', () => {
  const now = Date.parse('2026-10-19T02:00:00Z');
  const deferred = { loading: true, deferred: true, error: 'Request budget reached', retryAt: new Date(now + 3600_000).toISOString() };
  assert.equal(financialDayPollDelay(deferred, '', now), 60_000);
  assert.equal(financialDayPollDelay({ ...deferred, retryAt: new Date(now + 12_000).toISOString() }, '', now), 12_000);
  assert.equal(financialDayPollDelay({ ...deferred, retryAt: new Date(now - 1000).toISOString() }, '', now), 5000);
  assert.equal(financialDayPollDelay({ ...deferred, retryAt: 'bad timestamp' }, '', now), 60_000);
});

test('loading, incremental updates and ordinary errors have bounded independent cadences', () => {
  assert.equal(financialDayPollDelay({ loading: true }), 5000);
  assert.equal(financialDayPollDelay({ refreshing: true, partial: true }), 5000);
  assert.equal(financialDayPollDelay({ partial: true }), 60_000);
  assert.equal(financialDayPollDelay({}, 'Connection unavailable'), 30_000);
  assert.equal(financialDayPollDelay({ error: 'Source unavailable' }), 30_000);
});

test('closed days poll cached settlement progress without treating it as a full-day rebuild', () => {
  assert.equal(financialDayPollDelay({ loading: false, partial: false, pendingSwaps: 231,
    settlement: { status: 'pending', remaining: 231 } }), 60_000);
  assert.equal(financialDayPollDelay({ partial: false, pendingSwaps: 0,
    settlement: { status: 'complete', remaining: 0 } }), null);
  assert.equal(financialDayPollDelay({ partial: false, pendingSwaps: 82,
    settlement: { status: 'unavailable', remaining: 0 } }), null);
});

test('settlement checks retain provider deferral cadence without fast acquisition polling', () => {
  const now = Date.parse('2026-10-24T02:00:00Z');
  const pending = { partial: false, refreshing: false, settlement: { status: 'pending' } };
  assert.equal(financialDayPollDelay({ ...pending, error: 'Provider failed' }, '', now), 30_000);
  assert.equal(financialDayPollDelay({ ...pending, deferred: true, error: 'Budget reached',
    retryAt: new Date(now + 3600_000).toISOString() }, '', now), 60_000);
  assert.equal(financialDayPollDelay({ ...pending, deferred: true,
    retryAt: new Date(now + 12_000).toISOString() }, '', now), 12_000);
});

test('finished swap rankings keep polling independent incomplete or delayed pool coverage', () => {
  const now = Date.parse('2026-10-31T12:00:00Z');
  const closed = { partial:false,settlement:{status:'complete'},windowTo:'2026-10-30T04:00:00Z' };
  assert.equal(financialDayPollDelay({...closed,poolRanking:{complete:false,through:null}},'',now),60_000);
  assert.equal(financialDayPollDelay({...closed,poolRanking:{complete:true,through:closed.windowTo,stale:true}},'',now),60_000);
  assert.equal(financialDayPollDelay({...closed,poolRanking:{complete:true,through:'2026-10-29T21:30:00Z',fallback:true}},'',now),60_000);
  assert.equal(financialDayPollDelay({...closed,poolRanking:{complete:true,through:closed.windowTo,stale:false}},'',now),null);
});

test('open partial days refresh on financials:all:v1 model_ready with 15s debounce while closed/deferred days ignore SSE', () => {
  assert.equal(FINANCIAL_DAY_SSE_DEBOUNCE_MS, 15_000);
  assert.equal(shouldRefreshFinancialDayOnModelReady({ partial: true }), true);
  assert.equal(shouldRefreshFinancialDayOnModelReady({ partial: false }), false);
  assert.equal(shouldRefreshFinancialDayOnModelReady({ partial: true, deferred: true }), false);
  assert.equal(shouldRefreshFinancialDayOnModelReady({ partial: true, availability: 'before-tracking' }), false);
  assert.equal(shouldRefreshFinancialDayOnModelReady(null), false);

  const now = 1_000_000;
  assert.equal(financialDayLiveRefreshDelay(NaN, now), 0);
  assert.equal(financialDayLiveRefreshDelay(now - 20_000, now), 0);
  assert.equal(financialDayLiveRefreshDelay(now - 5_000, now), 10_000);
  assert.equal(financialDayLiveRefreshDelay(now, now), 15_000);
});
