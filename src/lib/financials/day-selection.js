import { localDateKey, localTimeZone } from '../utils/datetime.js';
import { financialCalendarWindow, financialPeriodWindow } from '../../../shared/financials/day-window.js';

export function financialDetailPicker({ now = Date.now(), timeZone = localTimeZone() } = {}) {
  return { min: '2021-04-13', max: localDateKey(now, timeZone) };
}

export function financialWeekPicker({ now = Date.now() } = {}) {
  return { min: '2021-04-12', max: new Date(now).toISOString().slice(0, 10) };
}

export function financialMonthPicker({ now = Date.now() } = {}) {
  return { min: '2021-04', max: new Date(now).toISOString().slice(0, 7) };
}

// Historical chart clicks retain their calendar label. The current UTC bucket
// opens local today, even while the chart and visitor have different dates.
export function selectFinancialDetailDay(day, { now = Date.now(), timeZone = localTimeZone(), source = 'picker' } = {}) {
  try {
    if (source === 'chart') {
      const chartDay = financialCalendarWindow(day, now, 'UTC').day;
      if (chartDay === localDateKey(now, 'UTC')) day = localDateKey(now, timeZone);
    }
    return financialCalendarWindow(day, now, timeZone).day;
  }
  catch { return ''; }
}

/**
 * Normalize a chart bar click, table row click, or picker value into a valid
 * drill-down target `{ period, start, endDay?, timeZone }` for any bucket grain.
 */
export function selectFinancialDetailPeriod(rawKey, grain = 'day', { now = Date.now(), timeZone = localTimeZone(), source = 'picker' } = {}) {
  const period = String(grain || 'day').trim().toLowerCase();
  if (period === 'day') {
    const day = selectFinancialDetailDay(rawKey, { now, timeZone, source });
    return day ? { period: 'day', start: day, endDay: day, timeZone } : null;
  }
  try {
    const win = financialPeriodWindow(period, rawKey, now, 'UTC');
    return {
      period: win.period,
      start: win.start,
      endDay: win.endDay,
      timeZone: win.period === 'hour' ? timeZone : 'UTC'
    };
  } catch {
    return null;
  }
}
