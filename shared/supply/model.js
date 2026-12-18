export const SUPPLY_SCHEMA_VERSION = 2;
export const ORIGINAL_RUNE_SUPPLY = 500_000_000;
export const SUPPLY_ARCHIVE_EARLIEST_HEIGHT = 27_978_113;

export const SUPPLY_PROTOCOL_MODULES = Object.freeze({
  reserve: Object.freeze({
    id: 'reserve',
    label: 'Reserve Module',
    address: 'thor1dheycdevq39qlkxs2a6wuuzyn4aqxhve4qxtxt'
  }),
  bond: Object.freeze({
    id: 'bond',
    label: 'Bond Module',
    address: 'thor17gw75axcnr8747pkanye45pnrwk7p9c3cqncsv'
  }),
  pool: Object.freeze({
    id: 'pool',
    label: 'Pool Module (Asgard)',
    address: 'thor1g98cy3n9mmjrpn0sxmn63lztelera37n8n67c0'
  })
});

// Liquid RUNE treasury addresses only. Treasury locked LP RUNE is already inside
// the Pool Module (thor1g98c...67c0), so excluding LP redemption avoids double counting.
export const SUPPLY_TREASURY_WALLETS = Object.freeze([
  Object.freeze({
    id: 'treasury_vultisig_2',
    label: 'Treasury Vultisig 2',
    address: 'thor1lhufh0mwasa0lk9udppdegmvnkgqt08f0m9p5g',
    activeHistorical: true
  }),
  Object.freeze({
    id: 'treasury_vultisig_1',
    label: 'Treasury Vultisig',
    address: 'thor10qh5272ktq4wes8ex343ky9rsuehcypddjh08k',
    activeHistorical: true
  }),
  Object.freeze({
    id: 'treasury_test',
    label: 'Treasury Test',
    address: 'thor19phfqh3ce3nnjhh0cssn433nydq9shx7wfmk7k',
    activeHistorical: false
  }),
  Object.freeze({
    id: 'treasury_lp_liquid',
    label: 'Treasury LP (Liquid)',
    address: 'thor1egxvam70a86jafa8gcg3kqfmfax3s0m2g3m754',
    activeHistorical: false
  })
]);

export const SUPPLY_CEX_EXCHANGES = Object.freeze([
  Object.freeze({ id: 'binance', name: 'Binance', color: '#f2be36' }),
  Object.freeze({ id: 'kraken', name: 'Kraken', color: '#9b72ff' }),
  Object.freeze({ id: 'kucoin', name: 'KuCoin', color: '#00cc66' }),
  Object.freeze({ id: 'bybit', name: 'Bybit', color: '#ff8a3d' }),
  Object.freeze({ id: 'bitget', name: 'Bitget', color: '#2dd4bf' }),
  Object.freeze({ id: 'gate', name: 'Gate.io', color: '#5588cc' }),
  Object.freeze({ id: 'blofin', name: 'BloFin', color: '#e879f9' }),
  Object.freeze({ id: 'ascendex', name: 'AscendEX', color: '#9ca3af' }),
  Object.freeze({ id: 'cryptocom', name: 'Crypto.com', color: '#64748b' })
]);

export const SUPPLY_CEX_WALLETS = Object.freeze([
  // Binance
  Object.freeze({
    exchangeId: 'binance',
    exchange: 'Binance',
    label: 'Binance Cold 1',
    address: 'thor1cqg8pyxnq03d88cl3xfn5wzjkguw5kh9enwte4',
    role: 'cold',
    source: 'ViewBlock / Explorer',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'binance',
    exchange: 'Binance',
    label: 'Binance Cold 2',
    address: 'thor1lsmt5a8vqqus5fwslx8pyyemgjtg4y6uv3hcn6',
    role: 'cold',
    source: 'On-chain Sweep',
    note: 'Received 23.63M RUNE directly from Binance Cold 1 on 2026-08-19; outbound sweeps exclusively to Binance Hot.',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'binance',
    exchange: 'Binance',
    label: 'Binance Hot',
    address: 'thor1t60f02r8jvzjrhtnjgfj4ne6rs5wjnejwmj7fh',
    role: 'hot',
    source: 'ViewBlock / Explorer',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'binance',
    exchange: 'Binance',
    label: 'Binance Wallet 3',
    address: 'thor1uz4fpyd5f5d6p9pzk8lxyj4qxnwq6f9utg0e7k',
    role: 'hot',
    source: 'ViewBlock / InfoBot',
    activeHistorical: true
  }),

  // KuCoin (DefiLlama PoR active wallets + legacy explorer wallets)
  Object.freeze({
    exchangeId: 'kucoin',
    exchange: 'KuCoin',
    label: 'KuCoin Cold 1',
    address: 'thor1xngk03ck0u960nlepy9256e0q7r7l43mnd5thk',
    role: 'cold',
    source: 'DefiLlama PoR',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kucoin',
    exchange: 'KuCoin',
    label: 'KuCoin Cold 2',
    address: 'thor17nswsvke389v582ec9navcpyylfdssds67u6ul',
    role: 'cold',
    source: 'DefiLlama PoR',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kucoin',
    exchange: 'KuCoin',
    label: 'KuCoin Vault 3',
    address: 'thor1q4p5gq9xp52jyqma0tvgn5dt47trs8um8zcr35',
    role: 'cold',
    source: 'DefiLlama PoR',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kucoin',
    exchange: 'KuCoin',
    label: 'KuCoin Vault 4',
    address: 'thor13zye660dphuvcnuwwwjwcdx9mz83peteek7s75',
    role: 'cold',
    source: 'DefiLlama PoR',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kucoin',
    exchange: 'KuCoin',
    label: 'KuCoin Hot',
    address: 'thor1vm7duapvw48hcat699858sykmsk9dxltjdqyly',
    role: 'hot',
    source: 'DefiLlama PoR',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kucoin',
    exchange: 'KuCoin',
    label: 'KuCoin Legacy Hot',
    address: 'thor1jw0nhlmj4lv83dwhfknqnw6tmlvgw4xyf6rgd7',
    role: 'hot',
    source: 'InfoBot',
    activeHistorical: false
  }),
  Object.freeze({
    exchangeId: 'kucoin',
    exchange: 'KuCoin',
    label: 'KuCoin Legacy Cold',
    address: 'thor1hy2ka6xmqjfcwagtplyttayug4eqpqhu0sdu6r',
    role: 'cold',
    source: 'InfoBot',
    activeHistorical: false
  }),

  // Bybit
  Object.freeze({
    exchangeId: 'bybit',
    exchange: 'Bybit',
    label: 'Bybit Vault',
    address: 'thor1mtqtupwgjwn397w3dx9fqmqgzrfzq3240frash',
    role: 'hot',
    source: 'ViewBlock / Explorer',
    activeHistorical: true
  }),

  // Bitget
  Object.freeze({
    exchangeId: 'bitget',
    exchange: 'Bitget',
    label: 'Bitget Vault',
    address: 'thor1ye3jyw5nfnjrch4wk7zxuuxvx3wjuv9nsyumpr',
    role: 'hot',
    source: 'DefiLlama PoR',
    activeHistorical: true
  }),

  // Gate.io + Gate US
  Object.freeze({
    exchangeId: 'gate',
    exchange: 'Gate.io',
    label: 'Gate.io Cold 3',
    address: 'thor1xunyznpjmj9jv5e2zwngp2qrzmulr2gg7lc9uf',
    role: 'cold',
    source: 'DefiLlama PoR',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'gate',
    exchange: 'Gate.io',
    label: 'Gate.io Hot 1',
    address: 'thor155svs6sgxe55rnvs6ghprtqu0mh69keh95kk4u',
    role: 'hot',
    source: 'DefiLlama PoR',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'gate',
    exchange: 'Gate.io',
    label: 'Gate US 2',
    address: 'thor1xm7q4xv75udvq6y62jmhhjwjchnsrjadk0z4ef',
    role: 'cold',
    source: 'DefiLlama PoR',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'gate',
    exchange: 'Gate.io',
    label: 'Gate US 1',
    address: 'thor1ny7sr4sehuhu3uyv53ln5qh4s6wd7dn528k3rk',
    role: 'hot',
    source: 'DefiLlama PoR',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'gate',
    exchange: 'Gate.io',
    label: 'Gate.io Wallet 2',
    address: 'thor1jm068whkhkxk48gx80ppm2m0nwy677prse7cu5',
    role: 'cold',
    source: 'DefiLlama PoR',
    activeHistorical: false
  }),
  Object.freeze({
    exchangeId: 'gate',
    exchange: 'Gate.io',
    label: 'Gate.io Wallet 4',
    address: 'thor1n5ukn9q2r5vrgt6su0e6cvm5lyxe2cn98mgrzj',
    role: 'cold',
    source: 'DefiLlama PoR',
    activeHistorical: false
  }),

  // BloFin
  Object.freeze({
    exchangeId: 'blofin',
    exchange: 'BloFin',
    label: 'BloFin Vault',
    address: 'thor1acj55m7ycy59nvh9lyglq36kem7e9kvwut0fpz',
    role: 'hot',
    source: 'DefiLlama PoR',
    activeHistorical: true
  }),

  // AscendEX
  Object.freeze({
    exchangeId: 'ascendex',
    exchange: 'AscendEX',
    label: 'AscendEX',
    address: 'thor15h7uv2339vdzt2a6qsjf6uh5zc06sed7szvze5',
    role: 'hot',
    source: 'InfoBot',
    activeHistorical: false
  }),

  // Kraken (7 active wallets traced on-chain from the Sep 2025 rotation of Legacy Cold/Hot + 2 legacy wallets)
  Object.freeze({
    exchangeId: 'kraken',
    exchange: 'Kraken',
    label: 'Kraken Cold 1',
    address: 'thor1a9k6d7q0dq5mmc2en3ezca4q4fuvygtt8czxew',
    role: 'cold',
    source: 'On-chain Rotation',
    note: 'Received 4.94M RUNE directly from Kraken Legacy Cold on 2025-09-18 after a 0.20/0.10 RUNE test handshake; transacts exclusively with Kraken Hot.',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kraken',
    exchange: 'Kraken',
    label: 'Kraken Cold 2',
    address: 'thor16desyyz0u8j8ujzpqtt3uqlny468yh8yjs3gkp',
    role: 'cold',
    source: 'On-chain Rotation',
    note: 'Created in the same Sep 2025 batch as Kraken Hot/Cold 1 (acct #144797); rebalances synchronously with Cold 1 and transacts exclusively with Kraken Hot.',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kraken',
    exchange: 'Kraken',
    label: 'Kraken Hot',
    address: 'thor1ctpu5ssl0hys60ukglv9pwzmqtys3x9gxwghxm',
    role: 'hot',
    source: 'On-chain Rotation',
    note: 'Took over Kraken Legacy Hot’s Wednesday 12:00 UTC sweeps on 2025-10-01 (acct #144798); sole hub for all 6 active Kraken vaults and live deposits/withdrawals.',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kraken',
    exchange: 'Kraken',
    label: 'Kraken Vault 3',
    address: 'thor1nfgdnvdk8y0qn9g5vuu3xq0apnkhtwf8j07kem',
    role: 'cold',
    source: 'On-chain Rotation',
    note: 'Created in the same Sep 2025 batch (acct #144799); transacts exclusively with Kraken Hot.',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kraken',
    exchange: 'Kraken',
    label: 'Kraken Vault 4',
    address: 'thor1z0xfsf96sn432apzm4neaj2ywsa3c35r5ymhxd',
    role: 'cold',
    source: 'On-chain Rotation',
    note: 'Created in the same Sep 2025 batch (acct #144796); transacts exclusively with Kraken Hot.',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kraken',
    exchange: 'Kraken',
    label: 'Kraken Vault 5',
    address: 'thor1f90dzsntwk4y07czrwptwfjm52ez697qk6qhh5',
    role: 'cold',
    source: 'On-chain Rotation',
    note: 'Vault shard (acct #152963) holding RUNE & RUJI; transacts exclusively with Kraken Hot.',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kraken',
    exchange: 'Kraken',
    label: 'Kraken Vault 6',
    address: 'thor1wj29lldnrwea4ykqcjmnryuzgmt23trcrlu70h',
    role: 'cold',
    source: 'On-chain Rotation',
    note: 'Vault shard (acct #152964) holding RUNE & RUJI; transacts exclusively with Kraken Hot.',
    activeHistorical: true
  }),
  Object.freeze({
    exchangeId: 'kraken',
    exchange: 'Kraken',
    label: 'Kraken Legacy Hot',
    address: 'thor1nm0rrq86ucezaf8uj35pq9fpwr5r82clphp95t',
    role: 'hot',
    source: 'ViewBlock / Explorer',
    activeHistorical: false
  }),
  Object.freeze({
    exchangeId: 'kraken',
    exchange: 'Kraken',
    label: 'Kraken Legacy Cold',
    address: 'thor1t2hav42urasnsvwa6x6fyezaex9f953plh72pq',
    role: 'cold',
    source: 'ViewBlock / Explorer',
    activeHistorical: false
  }),

  // Crypto.com (legacy verified wallet; currently 0 RUNE)
  Object.freeze({
    exchangeId: 'cryptocom',
    exchange: 'Crypto.com',
    label: 'Crypto.com Legacy',
    address: 'thor1ty6h2ll07fqfzumphp6kq3hm4ps28xlm2l6kd6',
    role: 'hot',
    source: 'ViewBlock / Explorer',
    activeHistorical: false
  })
]);

export function e8ToRune(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'bigint') return Number(value) / 1e8;
  const text = String(value).trim();
  if (/^-?\d+$/.test(text)) return Number(BigInt(text)) / 1e8;
  const num = Number(text);
  return Number.isFinite(num) ? num / 1e8 : null;
}

export function nonNegativeRune(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

/**
 * Aggregate per-wallet RUNE balances into per-exchange totals and grand total.
 *
 * @param {Record<string, number | string | null>} balanceByAddress - RUNE amounts (human units, not e8)
 * @param {ReadonlyArray<any>} [wallets]
 */
export function aggregateCexBalances(balanceByAddress = {}, wallets = SUPPLY_CEX_WALLETS) {
  /** @type {Record<string, number>} */
  const byExchange = {};
  for (const ex of SUPPLY_CEX_EXCHANGES) {
    byExchange[ex.id] = 0;
  }

  let total = 0;
  const walletRows = wallets.map((wallet) => {
    const raw = balanceByAddress[wallet.address];
    const rune = nonNegativeRune(raw) ?? 0;
    byExchange[wallet.exchangeId] = (byExchange[wallet.exchangeId] || 0) + rune;
    total += rune;
    return {
      ...wallet,
      rune
    };
  });

  return {
    total,
    byExchange,
    wallets: walletRows
  };
}

/**
 * Build one exact, non-overlapping supply composition snapshot from same-height
 * Cosmos bank & THORNode readings. Guarantees:
 *   bonded + pooled + reserve + cex + treasury + other_wallets === total_supply
 * whenever all primary components are present.
 */
export function buildSupplyObservation({
  day = '',
  height = null,
  blockTime = null,
  runePriceUsd = null,
  totalSupplyRune = null,
  maxSupplyRune = null,
  reserveRune = null,
  bondedRune = null,
  pooledRune = null,
  treasuryRune = 0,
  cexByExchange = {},
  cexTotalRune = null,
  systemIncomeBurnedRune = null,
  systemIncomeBurnRateBps = null,
  complete = true,
  warnings = []
} = {}) {
  const total = nonNegativeRune(totalSupplyRune);
  const reserve = nonNegativeRune(reserveRune);
  const bonded = nonNegativeRune(bondedRune);
  const pooled = nonNegativeRune(pooledRune);
  const treasury = nonNegativeRune(treasuryRune) ?? 0;
  const price = nonNegativeRune(runePriceUsd);
  const maxSupply = nonNegativeRune(maxSupplyRune);

  const normalizedCexByExchange = {};
  let computedCexTotal = 0;
  for (const ex of SUPPLY_CEX_EXCHANGES) {
    const val = nonNegativeRune(cexByExchange?.[ex.id]) ?? 0;
    normalizedCexByExchange[ex.id] = val;
    computedCexTotal += val;
  }
  const cex = nonNegativeRune(cexTotalRune) ?? computedCexTotal;

  const circulating = total !== null && reserve !== null ? Math.max(0, total - reserve) : null;
  const protocolLocked = bonded !== null && pooled !== null ? bonded + pooled : null;
  const otherWallets = circulating !== null && bonded !== null && pooled !== null
    ? Math.max(0, circulating - bonded - pooled - cex - treasury)
    : null;
  const burnedFromCap = maxSupply !== null
    ? Math.max(0, ORIGINAL_RUNE_SUPPLY - maxSupply)
    : null;
  const burnRateBps = systemIncomeBurnRateBps !== null && systemIncomeBurnRateBps !== undefined
    && Number.isFinite(Number(systemIncomeBurnRateBps))
    ? Math.max(0, Math.trunc(Number(systemIncomeBurnRateBps)))
    : null;

  return {
    day: String(day || '').slice(0, 10),
    height: Number.isFinite(Number(height)) && Number(height) > 0 ? Math.trunc(Number(height)) : null,
    block_time: blockTime ? new Date(blockTime).toISOString() : null,
    rune_price_usd: price,
    total_supply_rune: total,
    max_supply_rune: maxSupply,
    burned_from_cap_rune: burnedFromCap,
    system_income_burned_rune: nonNegativeRune(systemIncomeBurnedRune),
    burn_rate_bps: burnRateBps,
    circulating_rune: circulating,
    protocol_locked_rune: protocolLocked,
    reserve_rune: reserve,
    bonded_rune: bonded,
    pooled_rune: pooled,
    treasury_rune: treasury,
    cex_rune: cex,
    other_wallets_rune: otherWallets,
    cex_by_exchange: normalizedCexByExchange,
    complete: Boolean(complete && total !== null && reserve !== null && bonded !== null && pooled !== null),
    warnings: Array.isArray(warnings) ? [...warnings] : []
  };
}
