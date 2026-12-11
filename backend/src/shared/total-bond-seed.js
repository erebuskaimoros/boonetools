import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { integerAmount } from '../../../shared/financials/model.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_PATH = path.resolve(__dirname, '../../data/thorchain-total-bond-seed.json');

let cachedSeed = null;

/**
 * Loads the frozen historical THORChain bond-module RUNE seed (e8 integer
 * strings keyed by UTC day `YYYY-MM-DD`) used for dates prior to live on-chain
 * `/thorchain/balance/module/bond` collection (`2021-04-13` through `2026-11-29`).
 */
export function loadTotalBondSeed(filePath = SEED_PATH) {
  if (filePath === SEED_PATH && cachedSeed) return cachedSeed;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const days = {};
    let firstDay = null;
    let lastDay = null;
    for (const [day, value] of Object.entries(raw?.days || {})) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      const e8 = integerAmount(value);
      if (e8 === null || BigInt(e8) <= 0n) continue;
      days[day] = e8;
      if (!firstDay || day < firstDay) firstDay = day;
      if (!lastDay || day > lastDay) lastDay = day;
    }
    const seed = Object.freeze({
      schema: typeof raw?.schema === 'string' ? raw.schema : 'thorchain-total-bond-seed:v1',
      source: typeof raw?.source === 'string' ? raw.source : 'raynalytics:daily-tvl+daily-rune-supply',
      firstDay,
      lastDay,
      days: Object.freeze(days)
    });
    if (filePath === SEED_PATH) cachedSeed = seed;
    return seed;
  } catch {
    return Object.freeze({ schema: null, source: null, firstDay: null, lastDay: null, days: Object.freeze({}) });
  }
}
