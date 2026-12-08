const DAY_MS = 86400_000;
const DAY_SECONDS = 86400;
const HOUR_SECONDS = 3600;
const MIN_DAY = '2021-04-13';
const MIN_WEEK_START = '2021-04-12'; // UTC Monday of 2021-04-13
const MIN_MONTH = '2021-04';
const formatters = new Map();

export const FINANCIAL_DETAIL_PERIODS = Object.freeze(['hour', 'day', 'week', 'month']);

function utcDayString(seconds) {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function utcDayList(fromSec, toSec) {
  const days = [];
  for (let sec = fromSec; sec < toSec; sec += DAY_SECONDS) days.push(utcDayString(sec));
  return days;
}

export function financialTimeZone(value = 'UTC') {
  // Intl accepts ISO numeric offsets, while PostgreSQL interprets their signs
  // differently. Calendar caches use named IANA zones (including their aliases).
  if (typeof value !== 'string' || !value || value.length > 100 || /^[+-]/.test(value)) throw new Error('Invalid time zone');
  try { return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone; }
  catch { throw new Error('Invalid time zone'); }
}

export function financialLocalDay(timestamp, timeZone = 'UTC') {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    if (formatters.size >= 64) formatters.clear();
    formatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// Find the first instant of the calendar date, including zones whose clock
// advances at midnight. The next date is resolved independently: DST days
// must not be assumed to contain exactly 24 hours.
function midnight(day, timeZone) {
  const nominal = Date.parse(`${day}T00:00:00Z`) / 1000;
  let low = nominal - 36 * 3600, high = nominal + 36 * 3600;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (financialLocalDay(middle * 1000, timeZone) < day) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function financialCalendarWindow(day, now = Date.now(), timeZone = 'UTC') {
  const nominal = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '') || !Number.isFinite(nominal)
    || new Date(nominal).toISOString().slice(0, 10) !== day || day < '2021-04-13') {
    throw new Error('Day must be a valid calendar date from 2021-04-13 through today');
  }
  const zone = financialTimeZone(timeZone);
  const nextDay = new Date(nominal + DAY_MS).toISOString().slice(0, 10);
  const from = zone === 'UTC' ? nominal / 1000 : midnight(day, zone);
  const to = zone === 'UTC' ? from + DAY_MS / 1000 : midnight(nextDay, zone);
  if (from > now / 1000 || to <= from || financialLocalDay(from * 1000, zone) !== day) {
    throw new Error('Day must be a valid calendar date from 2021-04-13 through today');
  }
  return { day, from, to, ...(zone !== 'UTC' && { timeZone: zone }) };
}

/**
 * Resolve exact `[from, to)` epoch-second bounds for any Financials drill-down
 * bucket grain:
 * - `day`: local calendar day (backwards-compatible with `financialCalendarWindow`).
 * - `hour`: UTC clock hour (`YYYY-MM-DDTHH:00:00Z`), displayed locally in the UI.
 * - `week`: UTC Monday–Sunday calendar week matching chart weekly buckets.
 * - `month`: UTC calendar month (`YYYY-MM`) matching chart monthly buckets.
 */
export function financialPeriodWindow(period, start, now = Date.now(), timeZone = 'UTC') {
  const normalizedPeriod = String(period || '').trim().toLowerCase();
  if (!FINANCIAL_DETAIL_PERIODS.includes(normalizedPeriod)) {
    throw new Error('Period must be hour, day, week, or month');
  }
  const nowSec = Math.floor(now / 1000);
  if (normalizedPeriod === 'day') {
    const win = financialCalendarWindow(start, now, timeZone);
    const resolvedZone = win.timeZone || 'UTC';
    const utcDays = utcDayList(Math.floor(win.from / DAY_SECONDS) * DAY_SECONDS, Math.ceil(win.to / DAY_SECONDS) * DAY_SECONDS);
    return { period: 'day', start: win.day, endDay: win.day, ...win, timeZone: resolvedZone, utcDays };
  }
  if (normalizedPeriod === 'hour') {
    const raw = String(start || '').trim();
    const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):00:00(?:\.000)?Z$/.exec(raw);
    if (!match) throw new Error('Hour must be a UTC clock hour (YYYY-MM-DDTHH:00:00Z)');
    const ms = Date.parse(`${match[1]}T${match[2]}:00:00.000Z`);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 13) !== `${match[1]}T${match[2]}`) {
      throw new Error('Hour must be a valid UTC clock hour');
    }
    const from = Math.floor(ms / 1000);
    if (from < Date.parse(`${MIN_DAY}T00:00:00Z`) / 1000 || from > nowSec) {
      throw new Error('Hour must be from 2021-04-13 through the current hour');
    }
    const canonical = `${match[1]}T${match[2]}:00:00Z`;
    return {
      period: 'hour', start: canonical, day: match[1], endDay: match[1],
      from, to: from + HOUR_SECONDS, timeZone: 'UTC', utcDays: [match[1]]
    };
  }
  if (normalizedPeriod === 'week') {
    const raw = String(start || '').trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error('Week must be a valid calendar date (YYYY-MM-DD)');
    const ms = Date.parse(`${raw}T00:00:00Z`);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== raw) {
      throw new Error('Week must be a valid calendar date (YYYY-MM-DD)');
    }
    const date = new Date(ms);
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    const from = Math.floor(date.getTime() / 1000);
    const to = from + 7 * DAY_SECONDS;
    const startDay = utcDayString(from);
    const endDay = utcDayString(to - DAY_SECONDS);
    if (startDay < MIN_WEEK_START || from > nowSec) {
      throw new Error('Week must be from 2021-04-12 through the current week');
    }
    return {
      period: 'week', start: startDay, day: startDay, startDay, endDay,
      from, to, timeZone: 'UTC', utcDays: utcDayList(from, to)
    };
  }
  // month
  const raw = String(start || '').trim();
  const monthMatch = /^(\d{4}-\d{2})(?:-\d{2})?$/.exec(raw);
  if (!monthMatch) throw new Error('Month must be YYYY-MM or YYYY-MM-DD');
  const monthKey = monthMatch[1];
  const [yearNum, monthNum] = monthKey.split('-').map(Number);
  if (!Number.isInteger(yearNum) || !Number.isInteger(monthNum) || monthNum < 1 || monthNum > 12) {
    throw new Error('Month must be a valid calendar month (YYYY-MM)');
  }
  if (raw.length === 10) {
    const dayMs = Date.parse(`${raw}T00:00:00Z`);
    if (!Number.isFinite(dayMs) || new Date(dayMs).toISOString().slice(0, 10) !== raw) {
      throw new Error('Month date must be a valid calendar date');
    }
  }
  const from = Math.floor(Date.UTC(yearNum, monthNum - 1, 1) / 1000);
  const to = Math.floor(Date.UTC(yearNum, monthNum, 1) / 1000);
  if (monthKey < MIN_MONTH || from > nowSec) {
    throw new Error('Month must be from 2021-04 through the current month');
  }
  const startDay = utcDayString(from);
  const endDay = utcDayString(to - DAY_SECONDS);
  return {
    period: 'month', start: monthKey, day: startDay, startDay, endDay,
    from, to, timeZone: 'UTC', utcDays: utcDayList(from, to)
  };
}

/**
 * Classify how a period window overlaps the finalized-block swap ledger start.
 * - `before-tracking`: period ends at or before `ledgerStartMs` (or single hour starts before it).
 * - `partial-tracking`: multi-day period straddles `ledgerStartMs` (e.g. Oct 2026 / week of Oct 26).
 * - `tracked`: entire period starts at or after `ledgerStartMs`.
 */
export function periodLedgerCoverage(ledgerStartMs, bounds) {
  if (ledgerStartMs === null || !Number.isFinite(Number(ledgerStartMs)) || !bounds) {
    return { status: 'before-tracking', trackedFrom: null, coverageFrom: null, trackedDays: [] };
  }
  const startMs = Number(ledgerStartMs);
  const fromMs = bounds.from * 1000;
  const toMs = bounds.to * 1000;
  if (toMs <= startMs) {
    return { status: 'before-tracking', trackedFrom: null, coverageFrom: null, trackedDays: [] };
  }
  if (fromMs >= startMs) {
    return {
      status: 'tracked',
      trackedFrom: bounds.from,
      coverageFrom: null,
      trackedDays: Array.isArray(bounds.utcDays) ? bounds.utcDays : []
    };
  }
  if (bounds.period === 'hour' || bounds.period === 'day') {
    return { status: 'before-tracking', trackedFrom: null, coverageFrom: null, trackedDays: [] };
  }
  const trackedFrom = Math.max(bounds.from, Math.floor(startMs / 1000));
  const trackedDays = (Array.isArray(bounds.utcDays) ? bounds.utcDays : []).filter(
    (day) => Date.parse(`${day}T00:00:00Z`) + DAY_MS > startMs
  );
  return {
    status: 'partial-tracking',
    trackedFrom,
    coverageFrom: new Date(startMs).toISOString(),
    trackedDays
  };
}
