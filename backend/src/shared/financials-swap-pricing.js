const price = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
const timestamp = value => typeof value === 'number' ? value * 1000 : Date.parse(value);

/** Only a containing source interval can price a fee. Native RUNE prices from
 * the action are a fallback; an adjacent day's price is never substituted. */
export function priceFinancialSwapRowsAtPrices(rows, prices = []) {
  return rows.map(row => {
    const at = Date.parse(row.feeTimestamp || row.timestamp);
    const interval = prices.find(item => at >= timestamp(item.from) && at < timestamp(item.to) && price(item.price));
    const runePrice = price(interval?.price) ?? price(row.runePriceUsd);
    const feeRune = typeof row.feeRune === 'number' && Number.isFinite(row.feeRune) && row.feeRune >= 0 ? row.feeRune : null;
    const amount = feeRune !== null && runePrice !== null ? feeRune * runePrice : null;
    const feeUsd = Number.isFinite(amount) ? amount : null;
    const wsVolume = typeof row.volumeUsd !== 'number' && typeof row.swappedRune === 'number'
      && Number.isFinite(row.swappedRune) && row.swappedRune > 0 && runePrice !== null
      ? row.swappedRune * runePrice : null;
    const volumeUsd = typeof row.volumeUsd === 'number' && Number.isFinite(row.volumeUsd) ? row.volumeUsd
      : Number.isFinite(wsVolume) ? wsVolume : null;
    const { swappedRune, ...rest } = row;
    return { ...rest, ...(volumeUsd !== null || Object.hasOwn(row, 'volumeUsd') ? { volumeUsd } : {}),
      feeUsd, feeRate: feeUsd !== null && typeof volumeUsd === 'number' && volumeUsd > 0
        ? feeUsd / volumeUsd : null };
  });
}

const POST_CUTOFF_MAX_STALE_MS = 900_000;

async function readPostCutoffBlockPrices(client, { startMs, endMs, cutoffMs }) {
  if (typeof client?.query !== 'function' || endMs <= cutoffMs) return [];
  try {
    const reg = await client.query("select to_regclass('pool_analysis_swap_blocks') as rel");
    if (!reg?.rows?.[0]?.rel) return [];
    const anchorStartMs = Math.max(startMs, cutoffMs - POST_CUTOFF_MAX_STALE_MS);
    const { rows = [] } = await client.query(
      `with tail as (
         select block_time, rune_price_usd_e8::text as price_e8
         from pool_analysis_swap_blocks
         where block_time >= $1::timestamptz and block_time < $2::timestamptz
           and rune_price_usd_e8 is not null and rune_price_usd_e8 > 0
         order by block_time asc, height asc
       ), anchor as (
         select block_time, rune_price_usd_e8::text as price_e8
         from pool_analysis_swap_blocks
         where block_time >= $3::timestamptz and block_time < $1::timestamptz
           and rune_price_usd_e8 is not null and rune_price_usd_e8 > 0
         order by block_time desc, height desc limit 1
       )
       select block_time, price_e8 from anchor
       union all
       select block_time, price_e8 from tail
       order by block_time asc`,
      [new Date(cutoffMs).toISOString(), new Date(endMs).toISOString(), new Date(anchorStartMs).toISOString()]
    );
    const intervals = [];
    for (let index = 0; index < rows.length; index++) {
      const blockMs = new Date(rows[index].block_time).getTime();
      const rawPrice = String(rows[index].price_e8 ?? '');
      if (!Number.isFinite(blockMs) || !/^\d+$/.test(rawPrice)) continue;
      const priceE8 = BigInt(rawPrice);
      if (priceE8 <= 0n) continue;
      const nextMs = index + 1 < rows.length ? new Date(rows[index + 1].block_time).getTime() : endMs;
      const intervalStartMs = Math.max(cutoffMs, blockMs);
      const intervalEndMs = Math.min(endMs, Number.isFinite(nextMs) ? nextMs : endMs, blockMs + POST_CUTOFF_MAX_STALE_MS);
      if (intervalEndMs > intervalStartMs) {
        intervals.push({
          from: intervalStartMs / 1000,
          to: intervalEndMs / 1000,
          price: Number(priceE8) / 1e8
        });
      }
    }
    return intervals;
  } catch {
    return [];
  }
}

/** Read cached prices once for the requested interval. Completed UTC-day closes
 * are an explicit fallback after exact fifteen-minute observations and post-900s
 * live WS block prices, followed by the matching earnings interval and a native
 * RUNE action's own price. */
export async function priceFinancialSwapRows(client, rows, { from, to, prices = [] } = {}) {
  if (!rows.length) return [];
  const instants = rows.map(row => Date.parse(row.feeTimestamp || row.timestamp)).filter(Number.isFinite);
  if (!instants.length) return priceFinancialSwapRowsAtPrices(rows, prices);
  const start = Number.isFinite(from) ? from * 1000 : instants.reduce((a, b) => Math.min(a, b), Infinity);
  const end = Number.isFinite(to) ? to * 1000 : instants.reduce((a, b) => Math.max(a, b), -Infinity) + 1;
  const snapshots = (await client.query(`select distinct on (bucket_end) bucket_end, rune_price_usd::text
    from pool_analysis_intraday_snapshots where asset = any(array['BTC.BTC','ETH.ETH'])
      and rune_price_usd > 0 and bucket_end > $1::timestamptz and bucket_end <= $2::timestamptz
    order by bucket_end, asset`, [new Date(Math.floor(start / 900_000) * 900_000).toISOString(),
    new Date(Math.ceil(end / 900_000) * 900_000).toISOString()])).rows;
  const daily = (await client.query(`select distinct on (day) day::text, rune_price_usd::text
    from pool_analysis_daily where asset = any(array['BTC.BTC','ETH.ETH']) and rune_price_usd > 0 and not partial
      and day >= ($1::timestamptz at time zone 'UTC')::date and day <= ($2::timestamptz at time zone 'UTC')::date
    order by day, asset`, [new Date(start).toISOString(), new Date(end).toISOString()])).rows;
  const snapshotIntervals = snapshots.map(row => ({
    from: new Date(row.bucket_end).getTime() / 1000 - 900,
    to: new Date(row.bucket_end).getTime() / 1000,
    price: row.rune_price_usd
  }));
  const dailyIntervals = daily.map(row => ({
    from: Date.parse(`${row.day}T00:00:00Z`) / 1000,
    to: Date.parse(`${row.day}T00:00:00Z`) / 1000 + 86400,
    price: row.rune_price_usd
  }));
  const baseIntervals = [...snapshotIntervals, ...prices, ...dailyIntervals];
  const latest900sCutoffMs = snapshotIntervals.length
    ? snapshotIntervals.reduce((latest, item) => Math.max(latest, item.to * 1000), start)
    : start;
  const needsPostCutoffPricing = instants.some(at => at >= latest900sCutoffMs
    && !baseIntervals.some(item => at >= timestamp(item.from) && at < timestamp(item.to) && price(item.price)));
  const postCutoffIntervals = needsPostCutoffPricing
    ? await readPostCutoffBlockPrices(client, { startMs: start, endMs: end, cutoffMs: latest900sCutoffMs })
    : [];
  return priceFinancialSwapRowsAtPrices(rows, [
    ...snapshotIntervals,
    ...postCutoffIntervals,
    ...prices,
    ...dailyIntervals
  ]);
}
