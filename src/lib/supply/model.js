import { ORIGINAL_RUNE_SUPPLY, SUPPLY_CEX_EXCHANGES } from '../../../shared/supply/model.js';

export { ORIGINAL_RUNE_SUPPLY, SUPPLY_CEX_EXCHANGES };

export const SUPPLY_RANGES = Object.freeze([
  { id: '30d', label: '30D', days: 30 },
  { id: '60d', label: '60D', days: 60 },
  { id: '90d', label: '90D', days: 90 },
  { id: 'all', label: 'ALL', days: null }
]);

export const SUPPLY_SERIES = Object.freeze([
  {
    id: 'bonded',
    label: 'BONDED',
    color: '#5588cc',
    runeValue: (row) => row?.bondedRune ?? null
  },
  {
    id: 'pooled',
    label: 'POOLED',
    color: '#00cc66',
    runeValue: (row) => row?.pooledRune ?? null
  },
  {
    id: 'reserve',
    label: 'RESERVE',
    color: '#f2be36',
    runeValue: (row) => row?.reserveRune ?? null
  },
  {
    id: 'cex',
    label: 'CEX WALLETS',
    color: '#ff8a3d',
    runeValue: (row) => row?.cexRune ?? null
  },
  {
    id: 'treasury',
    label: 'TREASURY',
    color: '#2dd4bf',
    runeValue: (row) => row?.treasuryRune ?? null
  },
  {
    id: 'other_wallets',
    label: 'OTHER WALLETS',
    color: '#8b949e',
    runeValue: (row) => row?.otherWalletsRune ?? null
  }
]);

export const SUPPLY_CEX_CHART_EXCHANGES = Object.freeze([
  { id: 'binance', label: 'BINANCE', color: '#f2be36' },
  { id: 'kraken', label: 'KRAKEN', color: '#9b72ff' },
  { id: 'kucoin', label: 'KUCOIN', color: '#00cc66' },
  { id: 'bybit', label: 'BYBIT', color: '#ff8a3d' },
  { id: 'bitget', label: 'BITGET', color: '#2dd4bf' },
  { id: 'gate', label: 'GATE.IO', color: '#5588cc' },
  { id: 'blofin', label: 'BLOFIN', color: '#e879f9' }
]);

const exactNumberFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const decimalNumberFmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const priceFmt = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 3,
  maximumFractionDigits: 4
});

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function dayKey(value) {
  const s = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

export function normalizeSupplyRow(row = {}) {
  const cexByExchange = {};
  for (const ex of SUPPLY_CEX_EXCHANGES) {
    cexByExchange[ex.id] = finite(row.cex_by_exchange?.[ex.id]) ?? 0;
  }
  return {
    day: dayKey(row.day),
    height: finite(row.height),
    blockTime: row.block_time || null,
    runePriceUsd: finite(row.rune_price_usd),
    totalSupplyRune: finite(row.total_supply_rune),
    maxSupplyRune: finite(row.max_supply_rune),
    burnedFromCapRune: finite(row.burned_from_cap_rune),
    systemIncomeBurnedRune: finite(row.system_income_burned_rune),
    burnRateBps: finite(row.burn_rate_bps),
    circulatingRune: finite(row.circulating_rune),
    protocolLockedRune: finite(row.protocol_locked_rune),
    reserveRune: finite(row.reserve_rune),
    bondedRune: finite(row.bonded_rune),
    pooledRune: finite(row.pooled_rune),
    treasuryRune: finite(row.treasury_rune),
    cexRune: finite(row.cex_rune),
    otherWalletsRune: finite(row.other_wallets_rune),
    cexByExchange,
    complete: Boolean(row.complete),
    warnings: Array.isArray(row.warnings) ? row.warnings : []
  };
}

export function normalizeSupplyPayload(payload = {}) {
  const daily = (Array.isArray(payload.daily) ? payload.daily : [])
    .map(normalizeSupplyRow)
    .filter((row) => row.day && row.totalSupplyRune !== null)
    .sort((a, b) => a.day.localeCompare(b.day));
  const current = payload.current ? normalizeSupplyRow(payload.current) : (daily.at(-1) || null);
  const exchanges = (Array.isArray(payload.exchanges) ? payload.exchanges : []).map((ex) => ({
    id: String(ex.id || ''),
    name: String(ex.name || ''),
    color: String(ex.color || '#8b949e'),
    rune: finite(ex.rune) ?? 0,
    usd: finite(ex.usd),
    change30dRune: finite(ex.change_30d_rune),
    walletCount: finite(ex.wallet_count) ?? 0,
    activeWalletCount: finite(ex.active_wallet_count) ?? 0,
    wallets: (Array.isArray(ex.wallets) ? ex.wallets : []).map((w) => ({
      label: String(w.label || ''),
      address: String(w.address || ''),
      role: String(w.role || ''),
      source: String(w.source || ''),
      note: String(w.note || ''),
      rune: finite(w.rune) ?? 0,
      usd: finite(w.usd)
    }))
  }));
  const treasuryWallets = (Array.isArray(payload.treasury_wallets) ? payload.treasury_wallets : []).map((w) => ({
    id: String(w.id || ''),
    label: String(w.label || ''),
    address: String(w.address || ''),
    rune: finite(w.rune) ?? 0
  }));

  return {
    asOf: payload.as_of || current?.blockTime || null,
    originalSupplyRune: finite(payload.original_supply_rune) ?? ORIGINAL_RUNE_SUPPLY,
    startDate: dayKey(payload.start_date) || daily[0]?.day || '',
    endDate: dayKey(payload.end_date) || daily.at(-1)?.day || '',
    stale: Boolean(payload.stale),
    current,
    latestDaily: daily.at(-1) || null,
    daily,
    exchanges,
    treasuryWallets,
    cexComparisonDay: dayKey(payload.cex_comparison_day),
    coverage: payload.coverage || {},
    warnings: Array.isArray(payload.warnings) ? payload.warnings : []
  };
}

export function selectSupplyRange(rows = [], rangeId = 'all') {
  const ordered = Array.isArray(rows) ? rows : [];
  const range = SUPPLY_RANGES.find((candidate) => candidate.id === rangeId) || SUPPLY_RANGES.at(-1);
  if (!range.days || ordered.length <= range.days) return ordered;
  return ordered.slice(-range.days);
}

export function supplyMetricInUnit(runeValue, row, unit = 'rune') {
  if (!Number.isFinite(runeValue)) return null;
  if (unit === 'usd') {
    const price = finite(row?.runePriceUsd);
    return price !== null ? runeValue * price : null;
  }
  return runeValue;
}

export function supplyRowTotal(row, unit = 'rune') {
  if (!row) return null;
  const totalRune = row.totalSupplyRune;
  if (totalRune === null || !Number.isFinite(totalRune)) return null;
  return supplyMetricInUnit(totalRune, row, unit);
}

export function supplyStackValues(rows = [], unit = 'rune') {
  const available = rows.map(() => true);
  return SUPPLY_SERIES.map((series) =>
    rows.map((row, index) => {
      const val = supplyMetricInUnit(series.runeValue(row), row, unit);
      if (!available[index] || val === null || !Number.isFinite(val) || val < 0) {
        available[index] = false;
        return null;
      }
      return val === 0 ? null : val;
    })
  );
}

export function supplyCexStackValues(rows = [], unit = 'rune') {
  return SUPPLY_CEX_CHART_EXCHANGES.map((exchange) =>
    rows.map((row) => {
      const rune = finite(row?.cexByExchange?.[exchange.id]);
      if (rune === null || rune <= 0) return null;
      return supplyMetricInUnit(rune, row, unit);
    })
  );
}

export function supplyCexRowTotal(row, unit = 'rune') {
  if (!row) return null;
  return supplyMetricInUnit(row.cexRune, row, unit);
}

export function summarizeCexFlow(rows = []) {
  if (!Array.isArray(rows) || rows.length < 2) {
    return { startDay: '', endDay: '', deltaRune: null, deltaPct: null };
  }
  const first = rows[0];
  const last = rows.at(-1);
  const startVal = finite(first?.cexRune);
  const endVal = finite(last?.cexRune);
  if (startVal === null || endVal === null) {
    return { startDay: first?.day || '', endDay: last?.day || '', deltaRune: null, deltaPct: null };
  }
  const deltaRune = endVal - startVal;
  const deltaPct = startVal > 0 ? (deltaRune / startVal) * 100 : null;
  return {
    startDay: first.day,
    endDay: last.day,
    deltaRune,
    deltaPct
  };
}

export function formatSupplyRune(value, compact = false) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const amount = Number(value);
  const abs = Math.abs(amount);
  const sign = amount < 0 ? '−' : '';
  if (compact) {
    if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M ᚱ`;
    if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(abs < 10_000 ? 1 : 0)}K ᚱ`;
    return `${sign}${exactNumberFmt.format(Math.round(abs))} ᚱ`;
  }
  if (abs >= 100) return `${sign}${exactNumberFmt.format(Math.round(abs))} RUNE`;
  return `${sign}${decimalNumberFmt.format(abs)} RUNE`;
}

export function formatSupplyUsd(value, compact = false) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const amount = Number(value);
  const abs = Math.abs(amount);
  const sign = amount < 0 ? '−' : '';
  if (compact || abs >= 1_000_000) {
    if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
    if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
    if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(abs < 10_000 ? 1 : 0)}K`;
    return `${sign}$${decimalNumberFmt.format(abs)}`;
  }
  return `${sign}$${exactNumberFmt.format(Math.round(abs))}`;
}

export function formatSupplyAmount(value, unit = 'rune', compact = true) {
  return unit === 'usd' ? formatSupplyUsd(value, compact) : formatSupplyRune(value, compact);
}

export function summarizeSupplyRangeDeltas(rows = [], unit = 'rune') {
  if (!Array.isArray(rows) || rows.length < 2) {
    return {
      startDay: rows?.[0]?.day || '',
      endDay: rows?.at(-1)?.day || '',
      dayCount: rows?.length || 0,
      items: SUPPLY_SERIES.map((series) => ({
        id: series.id,
        label: series.label,
        color: series.color,
        startValue: null,
        endValue: null,
        delta: null,
        deltaPct: null
      }))
    };
  }
  const first = rows[0];
  const last = rows.at(-1);
  return {
    startDay: first.day,
    endDay: last.day,
    dayCount: rows.length,
    items: SUPPLY_SERIES.map((series) => {
      const startValue = supplyMetricInUnit(series.runeValue(first), first, unit);
      const endValue = supplyMetricInUnit(series.runeValue(last), last, unit);
      const delta = startValue !== null && endValue !== null ? endValue - startValue : null;
      const deltaPct = delta !== null && startValue > 0 ? (delta / startValue) * 100 : null;
      return {
        id: series.id,
        label: series.label,
        color: series.color,
        startValue,
        endValue,
        delta,
        deltaPct
      };
    })
  };
}

export function formatSignedAmount(value, unit = 'rune') {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const raw = Number(value);
  const prefix = raw > 0 ? '+' : raw < 0 ? '−' : '';
  const abs = Math.abs(raw);
  if (unit === 'usd') {
    if (abs >= 1_000_000_000) return `${prefix}$${(abs / 1_000_000_000).toFixed(2)}B`;
    if (abs >= 1_000_000) return `${prefix}$${(abs / 1_000_000).toFixed(2)}M`;
    if (abs >= 1_000) return `${prefix}$${(abs / 1_000).toFixed(1)}K`;
    return `${prefix}$${Math.round(abs)}`;
  }
  if (abs >= 1_000_000) return `${prefix}${(abs / 1_000_000).toFixed(2)}M ᚱ`;
  if (abs >= 1_000) return `${prefix}${(abs / 1_000).toFixed(1)}K ᚱ`;
  return `${prefix}${Math.round(abs)} ᚱ`;
}

export function formatSignedDelta(runeDelta, runePriceUsd = null, unit = 'rune') {
  if (runeDelta === null || runeDelta === undefined || !Number.isFinite(Number(runeDelta))) return '—';
  const raw = unit === 'usd'
    ? (Number.isFinite(Number(runePriceUsd)) ? Number(runeDelta) * Number(runePriceUsd) : null)
    : Number(runeDelta);
  return formatSignedAmount(raw, unit);
}

export function formatSupplyPct(part, whole, digits = 2) {
  if (!Number.isFinite(Number(part)) || !Number.isFinite(Number(whole)) || Number(whole) <= 0) return '—';
  return `${((Number(part) / Number(whole)) * 100).toFixed(digits)}%`;
}

export function formatSupplyPrice(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return priceFmt.format(Number(value));
}

export function shortAddress(address) {
  const text = String(address || '').trim();
  if (text.length <= 16) return text;
  return `${text.slice(0, 9)}…${text.slice(-6)}`;
}
