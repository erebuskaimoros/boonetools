import assert from 'node:assert/strict';
import test from 'node:test';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';

const {
  SUPPLY_CEX_WALLETS,
  SUPPLY_PROTOCOL_MODULES,
  SUPPLY_TREASURY_WALLETS,
  buildSupplyObservation
} = await import('../../shared/supply/model.js');
const {
  SUPPLY_MODEL_KEY,
  SUPPLY_WAKE_KIND,
  buildSupplyReadModel,
  createSupplyWakeHandler,
  fetchLiveSupplySnapshot,
  ingestSupplyDailyHistory
} = await import('../src/shared/supply.js');
const {
  handleSupply,
  resetSupplyWatchThrottle
} = await import('../src/handlers/supply.js');
const { runSupplyScheduler } = await import('../src/jobs/supply.js');

test('fetchLiveSupplySnapshot reuses thornode-core and treasury read models and limits THORNode calls when skipping legacy wallets', async () => {
  const fetchedPaths = [];
  const fetchThor = async (endpoint) => {
    fetchedPaths.push(endpoint);
    if (endpoint.includes(SUPPLY_PROTOCOL_MODULES.reserve.address)) {
      return { balance: { denom: 'rune', amount: '2512000000000000' } };
    }
    if (endpoint.includes(SUPPLY_PROTOCOL_MODULES.bond.address)) {
      return { balance: { denom: 'rune', amount: '10389000000000000' } };
    }
    if (endpoint.includes(SUPPLY_PROTOCOL_MODULES.pool.address)) {
      return { balance: { denom: 'rune', amount: '5006000000000000' } };
    }
    if (endpoint.includes('thor1cqg8pyxnq03d88cl3xfn5wzjkguw5kh9enwte4')) {
      return { balance: { denom: 'rune', amount: '3164000000000000' } };
    }
    if (endpoint.includes('thor1a9k6d7q0dq5mmc2en3ezca4q4fuvygtt8czxew')) {
      return { balance: { denom: 'rune', amount: '699000000000000' } };
    }
    return { balance: { denom: 'rune', amount: '0' } };
  };

  const treasuryEntries = SUPPLY_TREASURY_WALLETS.map((wallet, index) => ({
    address: wallet.address,
    balances: index === 0
      ? [{ asset: 'THOR.RUNE', chain: 'THOR', amount: 2_590_000 }]
      : (index === 1 ? [{ asset: 'THOR.RUNE', chain: 'THOR', amount: 20_000 }] : [])
  }));

  const live = await fetchLiveSupplySnapshot(null, {
    fetchThor,
    includeLegacyWallets: false,
    now: () => new Date('2026-12-18T01:00:00Z'),
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        rune_supply: { amount: { denom: 'rune', amount: '35373000000000000' } },
        mimir: { MAXRUNESUPPLY: 35962000000000000, SYSTEMINCOMEBURNRATEBPS: 100 },
        network: { rune_price_in_tor: '44200000' },
        lastblock: [{ chain: 'BTC', thorchain: 29144500 }]
      }
    }),
    getTreasurySnapshotReadModel: async () => ({
      payload: { sections: [{ entries: treasuryEntries }] }
    }),
    getBurnTrackerReadModel: async () => ({
      payload: { summary: { total_burned_e8: '230070000000000', burn_rate_bps: 100 }, daily: [] }
    }),
    getPreviousModel: async () => null
  });

  const activeCexCount = SUPPLY_CEX_WALLETS.filter((w) => w.activeHistorical).length;
  // Strictly 3 protocol modules + activeHistorical CEX wallets (0 calls for core/treasury/legacy).
  assert.equal(fetchedPaths.length, 3 + activeCexCount);
  assert.equal(live.observation.total_supply_rune, 353_730_000);
  assert.equal(live.observation.treasury_rune, 2_610_000);
  assert.equal(live.observation.cex_by_exchange.binance, 31_640_000);
  assert.equal(live.observation.cex_by_exchange.kraken, 6_990_000);
  assert.equal(live.observation.system_income_burned_rune, 2_300_700);
  assert.equal(live.observation.height, 29_144_500);
  const sum = live.observation.bonded_rune + live.observation.pooled_rune + live.observation.reserve_rune
    + live.observation.cex_rune + live.observation.treasury_rune + live.observation.other_wallets_rune;
  assert.equal(sum, live.observation.total_supply_rune);
});

test('ingestSupplyDailyHistory seals only missing or incomplete pol_tracker anchors', async () => {
  const persisted = [];
  const completeRow = buildSupplyObservation({
    day: '2026-12-16',
    height: 29127000,
    totalSupplyRune: 353_740_000,
    reserveRune: 25_130_000,
    bondedRune: 103_800_000,
    pooledRune: 50_050_000,
    treasuryRune: 2_600_000,
    cexByExchange: { binance: 48_000_000, kraken: 15_400_000 },
    complete: true
  });

  const result = await ingestSupplyDailyHistory(null, {
    pauseMs: 0,
    loadAnchors: async () => [
      { day: '2026-12-16', height: 29127000, blockTime: '2026-12-16T23:59:55Z', runePriceUsd: 0.44 },
      { day: '2026-12-17', height: 29141859, blockTime: '2026-12-17T23:59:58Z', runePriceUsd: 0.442 }
    ],
    loadRows: async () => [completeRow],
    getBurnTrackerReadModel: async () => ({
      payload: { daily: [{ day: '2026-12-17', cumulative_burn_e8: '230070699488287' }] }
    }),
    collectDay: async (anchor, opts) => buildSupplyObservation({
      day: anchor.day,
      height: anchor.height,
      blockTime: anchor.blockTime,
      runePriceUsd: anchor.runePriceUsd,
      totalSupplyRune: 353_732_065,
      reserveRune: 25_120_077,
      bondedRune: 103_745_302,
      pooledRune: 50_079_712,
      treasuryRune: 2_606_826,
      cexByExchange: { binance: 48_271_625, kraken: 15_424_175 },
      systemIncomeBurnedRune: opts.burnByDay.get(anchor.day),
      complete: true
    }),
    persistRow: async (_client, row) => {
      persisted.push(row);
    }
  });

  assert.equal(result.anchors_considered, 2);
  assert.equal(result.pending_days, 1);
  assert.equal(result.sealed_days, 1);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].day, '2026-12-17');
  assert.equal(persisted[0].cex_by_exchange.kraken, 15_424_175);
});

test('handleSupply serves 200, 304 ETag, 503 warming, and emits throttled viewer wake heartbeats', async () => {
  resetSupplyWatchThrottle();
  const wakes = [];
  let currentMs = 1_700_000_000_000;

  // Cold miss returns 503 and emits forceWarm wake.
  const warming = await handleSupply({ headers: {} }, new URL('http://localhost/supply'), {
    now: () => currentMs,
    notifyClient: {},
    getReadModel: async () => null,
    notifyWorkWake: async (_client, payload) => wakes.push(payload)
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(warming.status, 503);
  assert.equal(wakes.length, 1);
  assert.deepEqual(wakes[0], { kind: SUPPLY_WAKE_KIND, forceWarm: true });

  // Warm hit serves 200 + ETag and obeys 60s warm throttle.
  const payload = await buildSupplyReadModel(null, {
    loadRows: async () => [
      buildSupplyObservation({
        day: '2026-12-17',
        height: 29141859,
        runePriceUsd: 0.44,
        totalSupplyRune: 353_732_065,
        reserveRune: 25_120_077,
        bondedRune: 103_745_302,
        pooledRune: 50_079_712,
        treasuryRune: 2_606_826,
        cexByExchange: { binance: 48_271_625, kraken: 15_424_175 }
      })
    ],
    fetchLive: async () => ({
      observation: buildSupplyObservation({
        day: '2026-12-18',
        height: 29144500,
        blockTime: '2026-12-18T01:00:00Z',
        runePriceUsd: 0.44,
        totalSupplyRune: 353_730_000,
        reserveRune: 25_120_000,
        bondedRune: 103_890_000,
        pooledRune: 50_060_000,
        treasuryRune: 2_610_000,
        cexByExchange: { binance: 48_270_000, kraken: 15_424_175 }
      }),
      treasuryWallets: [],
      cexWallets: [
        { exchangeId: 'binance', label: 'Binance Cold 1', address: 'thor1cqg8pyxnq03d88cl3xfn5wzjkguw5kh9enwte4', role: 'cold', source: 'ViewBlock', rune: 48_270_000 },
        { exchangeId: 'kraken', label: 'Kraken Cold 1', address: 'thor1a9k6d7q0dq5mmc2en3ezca4q4fuvygtt8czxew', role: 'cold', source: 'On-chain Rotation', rune: 15_424_175 }
      ]
    })
  });

  const model = {
    key: SUPPLY_MODEL_KEY,
    schemaVersion: 2,
    etag: '"supply-v2-abc"',
    generatedAt: '2026-12-18T01:00:00.000Z',
    sourceUpdatedAt: '2026-12-18T01:00:00.000Z',
    publishedAt: '2026-12-18T01:00:00.000Z',
    freshUntil: '2026-12-18T01:10:00.000Z',
    ageSeconds: 12,
    stale: false,
    payload
  };

  currentMs += 10_000;
  const ok = await handleSupply({ headers: {} }, new URL('http://localhost/supply'), {
    now: () => currentMs,
    notifyClient: {},
    getReadModel: async () => model,
    notifyWorkWake: async (_client, p) => wakes.push(p)
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ok.status, 200);
  assert.equal(wakes.length, 1); // throttled within 60s
  const parsed = typeof ok.body === 'string' ? JSON.parse(ok.body) : ok.body;
  assert.equal(parsed.exchanges[0].id, 'binance');
  assert.equal(parsed.exchanges[1].id, 'kraken');

  // Matching ETag returns 304 and after 65s emits warm watch heartbeat.
  currentMs += 65_000;
  const notModified = await handleSupply(
    { headers: { 'if-none-match': ok.headers.ETag } },
    new URL('http://localhost/supply'),
    {
      now: () => currentMs,
      notifyClient: {},
      getReadModel: async () => model,
      notifyWorkWake: async (_client, p) => wakes.push(p)
    }
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(notModified.status, 304);
  assert.equal(wakes.length, 2);
  assert.deepEqual(wakes[1], { kind: SUPPLY_WAKE_KIND, forceWarm: false });
});

test('createSupplyWakeHandler enforces minimum spacing and runSupplyScheduler publishes model_ready', async () => {
  let currentMs = 1_700_000_000_000;
  const scheduled = [];
  let refreshes = 0;

  const handler = createSupplyWakeHandler({
    now: () => currentMs,
    minSpacingMs: 300_000,
    coldRefreshMaxAgeMs: 300_000,
    setTimeoutFn: (fn, delay) => {
      const id = scheduled.length + 1;
      scheduled.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeoutFn: (id) => {
      const entry = scheduled.find((item) => item.id === id);
      if (entry) entry.cleared = true;
    },
    refresh: async () => {
      refreshes += 1;
      return { committed: true };
    }
  });

  // First wake schedules immediately (delay 0).
  assert.equal(handler.handleWake({ kind: SUPPLY_WAKE_KIND, forceWarm: true }), true);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 0);
  scheduled[0].fn();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(refreshes, 1);

  // Second warm wake 1 minute later is ignored (within 5-min window).
  currentMs += 60_000;
  handler.handleWake({ kind: SUPPLY_WAKE_KIND, forceWarm: false });
  assert.equal(scheduled.length, 1);

  // Force wake 1 minute later respects minSpacingMs (4 min remaining).
  handler.handleWake({ kind: SUPPLY_WAKE_KIND, forceWarm: true });
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].delay, 240_000);
  await handler.stop();

  // Verify runSupplyScheduler checks legacy wallets during UTC hour 0 and skips them mid-day.
  const calls = [];
  const notifications = [];
  const runAt = async (iso) => runSupplyScheduler({
    now: () => new Date(iso),
    lockRunner: async (_key, fn) => fn({}),
    ingest: async () => ({ anchors_considered: 84, pending_days: 0, sealed_days: 0, failed_days: 0, errors: [] }),
    publish: async ({ build }) => ({ ok: true, payload: await build(), publishedAt: iso }),
    buildReadModel: async (_client, opts) => {
      calls.push(opts.includeLegacyWallets);
      return { current: { height: 29144500, cex_rune: 69_510_000 }, coverage: { observed_days: 84 } };
    },
    notifyModelReady: async (_client, payload) => notifications.push(payload)
  });

  await runAt('2026-12-18T00:20:00Z');
  await runAt('2026-12-18T14:20:00Z');
  assert.deepEqual(calls, [true, false]);
  assert.equal(notifications.length, 2);
  assert.equal(notifications[0].model, SUPPLY_MODEL_KEY);
});
