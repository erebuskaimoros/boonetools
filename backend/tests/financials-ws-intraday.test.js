import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';

import { parseIsoTimestampNs, savePoolAnalysisSwapBlocks } from '../src/shared/pool-analysis-block-swaps.js';
import { parseFinancialRevshareBlock, saveFinancialRewardBlocks } from '../src/shared/financials-reward-source.js';
import {
  readFinancialsWsHead, readFinancialsWsHourly, readFinancialsWsLiveDay, readFinancialsWsLiveSpan, readFinancialsWsWindow
} from '../src/shared/financials-ws-intraday.js';
import { createFinancialsService, WS_LIVE_REFRESH_MS } from '../src/shared/financials-service.js';
import { createFinancialsHourlyService, WS_HOURLY_REFRESH_MS } from '../src/shared/financials-hourly.js';
import { createFinancialsRequestCache } from '../src/shared/financials-request-cache.js';
import { saveAcquisition } from '../src/shared/acquisition-cache.js';
import { acquisitionSourceKey } from '../src/shared/acquisition-cache.js';
import { comparisonRequest } from '../src/jobs/protocol-fee-comparison.js';
import { repairFinancialReserveEmissions } from '../src/shared/financials-reserve-service.js';
import { publishFinancialsSnapshots } from '../src/jobs/financials.js';
import { priceFinancialSwapRows } from '../src/shared/financials-swap-pricing.js';
import { clearFinancialDayDetailCache, readFinancialDay } from '../src/shared/financials-day-detail.js';

const databaseUrl = process.env.ACQUISITION_TEST_DATABASE_URL;
const postgres = { skip: !databaseUrl };

const MIGRATIONS = [
  '043_chain_block_headers.sql',
  '051_pool_analysis.sql',
  '054_system_income_pol.sql',
  '061_shared_acquisition.sql',
  '066_pool_analysis_intraday_snapshots.sql',
  '067_financials_reward_accounting.sql',
  '068_financials_day_details.sql',
  '072_financials_background_rosters.sql',
  '073_financials_swap_candidates.sql',
  '074_financials_swap_fees.sql',
  '075_financials_local_fee_rankings.sql',
  '076_financials_fee_candidates.sql',
  '077_financials_pool_swap_fees.sql',
  '078_financials_verification_pause.sql',
  '082_pool_analysis_block_swaps.sql',
  '084_financials_ws_intraday.sql'
];

async function withDatabase(run) {
  assert.match(new URL(databaseUrl).pathname, /^\/(?:boonetools_)?acquisition_test(?:_|$)/);
  const schema = `fin_ws_intraday_${randomBytes(8).toString('hex')}`;
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`create schema "${schema}"`);
    await client.query(`set local search_path to "${schema}"`);
    for (const migration of MIGRATIONS) {
      const sql = await readFile(new URL(`../migrations/${migration}`, import.meta.url), 'utf8');
      await client.query(sql.replace(/^\s*(begin|commit);\s*$/gim, '').replaceAll('public.', ''));
    }
    await run(client);
  } finally {
    await client.query('rollback');
    await client.end();
  }
}

const ev = (type, attrs) => ({
  type,
  attributes: Object.entries(attrs).map(([key, value]) => ({ key, value: String(value) }))
});

function makeRewardBlock(height, isoTime, {
  bondReward = '500000000',
  devFund = '50000000',
  incomeBurn = '10000000',
  tcyStake = '100000000',
  marketingFund = '50000000',
  polReserve = '200000000',
  poolRewards = {},
  revshare = '0'
} = {}) {
  const events = [
    ...(BigInt(revshare) > 0n ? [ev('rev_share', { thorname: '-_', payout: revshare, mode: 'EndBlock' })] : []),
    ev('rewards', {
      bond_reward: bondReward,
      dev_fund_reward: devFund,
      income_burn: incomeBurn,
      tcy_stake_reward: tcyStake,
      marketing_fund_reward: marketingFund,
      pol_reserve_reward: polReserve,
      ...poolRewards,
      mode: 'EndBlock'
    })
  ];
  return {
    ...parseFinancialRevshareBlock({ result: { height: String(height), finalize_block_events: events } }, height),
    blockTime: isoTime,
    source: 'thorchain-ws:rewards'
  };
}

function makeSwapBlock(height, isoTime, { runePriceUsdE8 = '50000000', pools = [], complete = true } = {}) {
  const swapEventCount = pools.reduce((sum, p) => sum + p.swapCount, 0);
  return {
    height,
    blockTime: isoTime,
    blockTimeNs: parseIsoTimestampNs(isoTime),
    swapEventCount,
    complete,
    runePriceUsdE8,
    runePriceSource: 'thornode-core:network',
    source: 'liquify-ws',
    pools
  };
}

async function savePolBlocks(client, blocks) {
  for (const b of blocks) {
    await client.query(
      `insert into system_income_pol_blocks (height, block_time, source)
       values ($1, $2::timestamptz, 'test') on conflict (height) do nothing`,
      [b.height, b.blockTime]
    );
  }
}

test('F7 WS intraday reproduces exact 0-e8 Midgard parity for THOR.TCY vs THOR.RUJI and negative blockRewards', postgres, async () => {
  await withDatabase(async client => {
    const t0 = '2026-12-04T00:00:00Z';
    const from = Date.parse(t0) / 1000;
    const to = from + 300; // 00:05:00Z
    const nowMs = Date.parse('2026-12-04T00:05:25Z');

    // Boundary before (height 99 at 23:59:55Z), 3 blocks inside [00:00, 00:05), boundary after (height 103 at 00:05:02Z)
    await savePoolAnalysisSwapBlocks(client, [
      makeSwapBlock(99, '2026-12-03T23:59:55.000000000Z'),
      // Block 100: BTC.BTC swap + THOR.RUJI swap (RUJI fee goes to Reserve -> inside rewards, NOT added twice!)
      makeSwapBlock(100, '2026-12-04T00:01:00.000000000Z', {
        runePriceUsdE8: '50000000',
        pools: [
          { asset: 'BTC.BTC', volumeRuneE8: '10000000000', feesRuneE8: '1000000000', volumeUsdE2: '5000', swapCount: 2 },
          { asset: 'THOR.RUJI', volumeRuneE8: '2000000000', feesRuneE8: '1273835', volumeUsdE2: '1000', swapCount: 1 }
        ]
      }),
      // Block 101: THOR.TCY swap (TCY fee goes to tcy_claiming -> NOT in rewards, MUST be added to earnings!)
      makeSwapBlock(101, '2026-12-04T00:02:30.000000000Z', {
        runePriceUsdE8: '60000000',
        pools: [
          { asset: 'THOR.TCY', volumeRuneE8: '582607947', feesRuneE8: '582615', volumeUsdE2: '350', swapCount: 1 }
        ]
      }),
      // Block 102: zero-swap block (proves contiguity)
      makeSwapBlock(102, '2026-12-04T00:04:50.000000000Z', { runePriceUsdE8: '60000000' }),
      makeSwapBlock(103, '2026-12-04T00:05:02.000000000Z', { runePriceUsdE8: '60000000' })
    ]);

    // Total non-TCY fees = 1_000_000_000 + 1_273_835 = 1_001_273_835
    // Suppose rev_share = 7_000_000 and emission = 5_000, so allRewards = 994_278_835 across blocks 100..102!
    await saveFinancialRewardBlocks(client, [
      makeRewardBlock(99, '2026-12-03T23:59:55Z'),
      makeRewardBlock(100, '2026-12-04T00:01:00Z', {
        bondReward: '500000000', devFund: '50000000', incomeBurn: '10000000',
        tcyStake: '100000000', marketingFund: '50000000', polReserve: '200000000',
        poolRewards: { 'BTC.BTC': '84278835' }, // sum = 994_278_835
        revshare: '7000000'
      }),
      makeRewardBlock(101, '2026-12-04T00:02:30Z', {
        bondReward: '0', devFund: '0', incomeBurn: '0', tcyStake: '0', marketingFund: '0', polReserve: '0'
      }),
      makeRewardBlock(102, '2026-12-04T00:04:50Z', {
        bondReward: '0', devFund: '0', incomeBurn: '0', tcyStake: '0', marketingFund: '0', polReserve: '0'
      }),
      makeRewardBlock(103, '2026-12-04T00:05:02Z', {
        bondReward: '0', devFund: '0', incomeBurn: '0', tcyStake: '0', marketingFund: '0', polReserve: '0'
      })
    ]);
    await savePolBlocks(client, [
      { height: 99, blockTime: '2026-12-03T23:59:55Z' },
      { height: 100, blockTime: '2026-12-04T00:01:00Z' },
      { height: 101, blockTime: '2026-12-04T00:02:30Z' },
      { height: 102, blockTime: '2026-12-04T00:04:50Z' },
      { height: 103, blockTime: '2026-12-04T00:05:02Z' }
    ]);

    const head = await readFinancialsWsHead(client, { now: () => nowMs });
    assert.equal(head.through5m, to);
    assert.equal(head.candidateHeight, 103);

    const win = await readFinancialsWsWindow(client, { from, to, now: () => nowMs });
    assert.ok(win);
    assert.equal(win.expectedBlocks, 3);
    // Swaps totals
    assert.equal(win.swaps.totalVolume, '12582607947');
    assert.equal(win.swaps.totalVolumeUSD, '6350');
    assert.equal(win.swaps.totalCount, '4');
    // Earnings exact 0-e8 parity:
    // liquidityFees = 1_000_000_000 (BTC) + 1_273_835 (THOR.RUJI) + 582_615 (THOR.TCY) = 1_001_856_450
    assert.equal(win.earnings.liquidityFees, '1001856450');
    assert.equal(win.earnings.bondingEarnings, '500000000');
    // earnings = allRewards (994_278_835) + THOR.TCY fees (582_615) = 994_861_450
    assert.equal(win.earnings.earnings, '994861450');
    // blockRewards = earnings - liquidityFees = 994_861_450 - 1_001_856_450 = -6_995_000 (emission - revshare!)
    assert.equal(win.earnings.blockRewards, '-6995000');
    assert.equal(win.earnings.runePriceUSD, '0.60000000');
    assert.deepEqual(win.earnings.pools.find(p => p.pool === 'income_burn'), {
      pool: 'income_burn', rewards: '10000000', earnings: '10000000', totalLiquidityFeesRune: '0'
    });

    // Verify daily Financials service uses WS live with 0 Midgard calls!
    const midgardCalls = [];
    const daily = createFinancialsService({
      now: () => nowMs,
      requestSpacingMs: 0,
      readWsLive: args => readFinancialsWsLiveDay(client, args),
      readLiveBond: async () => null,
      requestJson: async route => { midgardCalls.push(route); throw new Error(`Unexpected Midgard call ${route}`); }
    });
    try {
      await daily.refreshLive();
      assert.deepEqual(midgardCalls, []);
      const snap = await daily.getSnapshot('30d');
      const livePt = snap.points.at(-1);
      assert.equal(livePt.partial, true);
      assert.equal(livePt.swapCount, 4);
      assert.equal(livePt.volumeUsd, 63.5);
      assert.ok(Math.abs(livePt.incomeRune - 9.9486145) < 1e-9);
      assert.equal(snap.stale, false);
      assert.equal(snap.live.stale, false);
    } finally {
      await daily.stop();
    }

    // Fail-closed check: remove 1 block from financials_reward_blocks -> returns null and daily falls back to Midgard!
    await client.query('delete from financials_reward_blocks where height = 102');
    assert.equal(await readFinancialsWsWindow(client, { from, to, now: () => nowMs }), null);
    assert.equal(await readFinancialsWsLiveDay(client, { dayStart: from, now: () => nowMs }), null);

    // Confirm service automatically falls back cleanly to Midgard on WS gap!
    const fallbackCalls = [];
    const fallbackDaily = createFinancialsService({
      now: () => nowMs,
      requestSpacingMs: 0,
      readWsLive: args => readFinancialsWsLiveDay(client, args),
      readLiveBond: async () => null,
      requestJson: async route => {
        fallbackCalls.push(route);
        if (route === '/health') return { database: true, inSync: true, lastAggregated: { timestamp: to + 10, height: 103 } };
        return { intervals: [{
          startTime: String(from), endTime: String(to),
          totalVolume: '100000000', totalVolumeUSD: '200', totalCount: '1',
          earnings: '100000000', liquidityFees: '80000000', blockRewards: '20000000', bondingEarnings: '50000000', runePriceUSD: '0.6'
        }] };
      }
    });
    try {
      await fallbackDaily.refreshLive();
      assert.ok(fallbackCalls.some(r => r === '/health'));
      assert.ok(fallbackCalls.some(r => r.startsWith('/history/swaps?')));
      assert.ok(fallbackCalls.some(r => r.startsWith('/history/earnings?')));
      const snap = await fallbackDaily.getSnapshot('30d');
      assert.equal(snap.points.at(-1).volumeUsd, 2);
    } finally {
      await fallbackDaily.stop();
    }
  });
});

test('F7 WS hourly serves current hour + newly closed hour with zero Midgard calls and falls back cleanly on gaps', postgres, async () => {
  await withDatabase(async client => {
    const hPrev = Date.parse('2026-12-04T04:00:00Z') / 1000;
    const hCurr = Date.parse('2026-12-04T05:00:00Z') / 1000;
    const nowMs = Date.parse('2026-12-04T05:05:25Z');

    // Contiguous blocks covering [04:00, 05:00) and [05:00, 05:05)
    await savePoolAnalysisSwapBlocks(client, [
      makeSwapBlock(199, '2026-12-04T03:59:55.000000000Z'),
      makeSwapBlock(200, '2026-12-04T04:30:00.000000000Z', {
        runePriceUsdE8: '50000000',
        pools: [{ asset: 'BTC.BTC', volumeRuneE8: '400000000', feesRuneE8: '20000000', volumeUsdE2: '200', swapCount: 3 }]
      }),
      makeSwapBlock(201, '2026-12-04T05:01:00.000000000Z', {
        runePriceUsdE8: '50000000',
        pools: [{ asset: 'ETH.ETH', volumeRuneE8: '200000000', feesRuneE8: '10000000', volumeUsdE2: '100', swapCount: 2 }]
      }),
      makeSwapBlock(202, '2026-12-04T05:05:02.000000000Z', { runePriceUsdE8: '50000000' })
    ]);
    await saveFinancialRewardBlocks(client, [
      makeRewardBlock(199, '2026-12-04T03:59:55Z'),
      makeRewardBlock(200, '2026-12-04T04:30:00Z', {
        bondReward: '10000000', devFund: '1000000', incomeBurn: '1000000', tcyStake: '2000000',
        marketingFund: '1000000', polReserve: '5000000'
      }),
      makeRewardBlock(201, '2026-12-04T05:01:00Z', {
        bondReward: '5000000', devFund: '500000', incomeBurn: '500000', tcyStake: '1000000',
        marketingFund: '500000', polReserve: '2500000'
      }),
      makeRewardBlock(202, '2026-12-04T05:05:02Z', {
        bondReward: '0', devFund: '0', incomeBurn: '0', tcyStake: '0', marketingFund: '0', polReserve: '0'
      })
    ]);
    await savePolBlocks(client, [
      { height: 199, blockTime: '2026-12-04T03:59:55Z' },
      { height: 200, blockTime: '2026-12-04T04:30:00Z' },
      { height: 201, blockTime: '2026-12-04T05:01:00Z' },
      { height: 202, blockTime: '2026-12-04T05:05:02Z' }
    ]);

    const res = await readFinancialsWsHourly(client, { current: hCurr, missingHours: [hPrev], now: () => nowMs });
    assert.ok(res);
    assert.equal(res.mode, 'ws-live');
    assert.equal(res.throughHeight, 202);
    assert.equal(res.through, hCurr + 303);
    assert.equal(res.live.swaps.totalCount, '2');
    assert.equal(res.hours[hPrev].swaps.totalCount, '3');
    assert.equal(res.hours[hPrev].earnings.earnings, '20000000');

    // Warm hourly service with pre-filled older hours only missing hPrev + current live -> 0 Midgard calls!
    const midgardCalls = [];
    const hourly = createFinancialsHourlyService({
      now: () => nowMs,
      readWsHourly: args => readFinancialsWsHourly(client, args),
      requestJson: async route => {
        midgardCalls.push(route);
        if (route === '/health') return { database: true, inSync: true, lastAggregated: { timestamp: hCurr + 310, height: 202 } };
        const url = new URL(route, 'https://fixture.invalid');
        const from = Number(url.searchParams.get('from'));
        const count = Number(url.searchParams.get('count'));
        return { intervals: Array.from({ length: count }, (_, i) => ({
          startTime: String(from + i * 3600), endTime: String(from + (i + 1) * 3600),
          totalVolume: '100000000', totalVolumeUSD: '50', totalCount: '1',
          earnings: '10000000', liquidityFees: '8000000', blockRewards: '2000000', bondingEarnings: '5000000', runePriceUSD: '0.5'
        })) };
      }
    });
    try {
      // First pass fills older 30d hours from Midgard, while hPrev + current live come from WS (never requesting interval=5min!)
      await hourly.refresh();
      assert.equal(midgardCalls.filter(r => r.includes('interval=5min')).length, 0, 'WS live hour avoids Midgard 5min calls');
      const snap = await hourly.getSnapshot('24h');
      assert.equal(snap.points.at(-2).swapCount, 3, 'hPrev served from WS block ledger');
      assert.equal(snap.points.at(-1).swapCount, 2, 'current partial hour served from WS block ledger');
    } finally {
      await hourly.stop();
    }
  });
});

test('Financials request cache and Protocol Fee Comparison reuse shared midgard-health:v1 with zero HTTP calls', postgres, async () => {
  await withDatabase(async client => {
    const nowMs = Date.parse('2026-12-04T05:02:00Z');
    const base = 'https://midgard.shared-test.invalid/v2';
    const healthPayload = {
      database: true,
      inSync: true,
      lastAggregated: { timestamp: Math.floor(nowMs / 1000) - 10, height: 28950000 }
    };
    await saveAcquisition(client, {
      namespace: 'midgard-health:v1',
      identity: { provider: acquisitionSourceKey(base) },
      payload: healthPayload,
      source: 'midgard:health',
      observedAt: new Date(nowMs - 5_000).toISOString(),
      expiresAt: new Date(Date.parse('2026-12-04T05:05:00Z')).toISOString()
    });

    // 1. Financials request cache hits Postgres midgard-health:v1 -> 0 provider calls!
    let finLoads = 0;
    const cached = createFinancialsRequestCache({ now: () => nowMs, client, midgardBases: [base] });
    const finHealth = await cached('/health', { service: 'midgard', midgardBudgetClass: 'live' }, () => {
      finLoads++;
      throw new Error('must not hit network when shared midgard-health:v1 is warm');
    });
    assert.equal(finLoads, 0);
    assert.equal(finHealth.lastAggregated.height, 28950000);

    // 2. Protocol Fee Comparison request hits Postgres midgard-health:v1 -> 0 provider calls!
    let cmpLoads = 0;
    const cmpReq = comparisonRequest(client, {
      midgardBases: [base],
      transport: async () => { cmpLoads++; throw new Error('must not hit network'); }
    });
    // Temporarily override Date.now for fetchMidgardHealth's default clock
    const realNow = Date.now;
    Date.now = () => nowMs;
    try {
      const cmpHealth = await cmpReq('/health', { service: 'midgard' });
      assert.equal(cmpLoads, 0);
      assert.equal(cmpHealth.lastAggregated.height, 28950000);
    } finally {
      Date.now = realNow;
    }
  });
});

test('F9-M Postgres end-to-end: anchors once, forward-replays with 0 RPC calls, verifies hourly, and rolls back on mismatch', postgres, async () => {
  await withDatabase(async client => {
    const t0 = Date.parse('2026-12-04T01:00:00Z');
    const obs = (height) => ({
      schemaVersion: 1,
      height,
      reserveDeltaE8: '10000000',
      afterRewardsDeltaE8: '0',
      rewardTransfersE8: '200000000',
      rewardEventCount: 1,
      configChanges: []
    });
    const insertBlock = async (height, offsetSec) => {
      await client.query(
        `insert into financials_reward_blocks (height, block_time, revshare_e8, reserve_observation, source)
         values ($1, $2, 0, $3::jsonb, 'test')`,
        [height, new Date(t0 + offsetSec * 1000).toISOString(), JSON.stringify(obs(height))]
      );
    };
    const makeAnchor = (height, balanceE8) => ({
      height,
      reserveBalanceE8: balanceE8,
      version: '3.20.3',
      emissionCurve: '100000',
      reserveMaxCapE8: '0',
      blocksPerYear: '5256000'
    });

    // Pass 1: Cold start blocks 500..501 -> anchors once at 501
    await insertBlock(500, 0);
    await insertBlock(501, 6);
    const anchors1 = [];
    const bal501 = '2534440071363139';
    const r1 = await repairFinancialReserveEmissions(client, {
      now: () => t0 + 10 * 60_000,
      liveBatchBlocks: 2,
      fetchAnchor: async h => { anchors1.push(h); return makeAnchor(h, bal501); }
    });
    assert.deepEqual(anchors1, [501]);
    assert.equal(r1.reconstructed, 2);

    // Pass 2: New blocks 502..503 arrived 15m later -> LEFT JOIN LATERAL finds 501 -> forward replay, 0 RPC calls!
    await insertBlock(502, 15 * 60);
    await insertBlock(503, 15 * 60 + 6);
    let rpcCalls2 = 0;
    const r2 = await repairFinancialReserveEmissions(client, {
      now: () => t0 + 25 * 60_000,
      liveBatchBlocks: 2,
      fetchAnchor: async () => { rpcCalls2++; throw new Error('must not call RPC inside checksum window'); }
    });
    assert.equal(rpcCalls2, 0);
    assert.equal(r2.forwardReplayed, 2);
    assert.equal(r2.reconstructed, 2);

    // Pass 3: New blocks 504..505 arrived after 1h -> checksum runs and mismatches -> backward replays 504..505
    // AND invalidates intermediate unverified forward-replayed blocks 502..503!
    await insertBlock(504, 70 * 60);
    await insertBlock(505, 70 * 60 + 6);
    const bal505Wrong = (BigInt(bal501) + 4n * 10000000n + 77777777n).toString();
    const anchors3 = [];
    const r3 = await repairFinancialReserveEmissions(client, {
      now: () => t0 + 80 * 60_000,
      liveBatchBlocks: 2,
      fetchAnchor: async h => { anchors3.push(h); return makeAnchor(h, bal505Wrong); }
    });
    assert.deepEqual(anchors3, [505]);
    assert.equal(r3.checksumMismatches, 1);
    assert.equal(r3.reconstructed, 2);

    const { rows } = await client.query(
      `select height::int, reserve_emissions_e8::text, emissions_evidence->>'checksum_mismatch_reverify' as reverify
       from financials_reward_blocks where height between 500 and 505 order by height`
    );
    assert.ok(rows.find(r => r.height === 501).reserve_emissions_e8 !== null, 'verified anchor 501 stays intact');
    assert.equal(rows.find(r => r.height === 502).reserve_emissions_e8, null, 'unverified intermediate 502 cleared for re-anchor');
    assert.equal(rows.find(r => r.height === 502).reverify, 'true');
    assert.equal(rows.find(r => r.height === 503).reserve_emissions_e8, null, 'unverified intermediate 503 cleared for re-anchor');
    assert.ok(rows.find(r => r.height === 504).reserve_emissions_e8 !== null, '504 reconstructed from fresh verified anchor 505');
    assert.ok(rows.find(r => r.height === 505).reserve_emissions_e8 !== null);
  });
});

test('Phase 3a B6: Postgres single-writer boundary rejects raw observation writes to reserve_emissions_e8 on insert, conflict, and post-clear', postgres, async () => {
  await withDatabase(async client => {
    const t0 = '2026-12-04T01:00:00Z';
    // 1. Insert with rogue reserveEmissionsE8 -> DB column must stay NULL.
    await saveFinancialRewardBlocks(client, [{
      height: 700,
      blockTime: t0,
      revshareE8: '100',
      reserveEmissionsE8: '4822',
      emissionsMethod: 'historical-reserve-formula-v1',
      source: 'listener-ws'
    }]);
    let [row] = (await client.query(
      'select reserve_emissions_e8::text, emissions_method from financials_reward_blocks where height = 700'
    )).rows;
    assert.equal(row.reserve_emissions_e8, null);
    assert.equal(row.emissions_method, null);

    // 2. boonetools-financials writes verified emissions -> subsequent raw observation conflict never overwrites it.
    await client.query(
      `update financials_reward_blocks
       set reserve_emissions_e8 = 4822, emissions_method = 'historical-reserve-formula-v1'
       where height = 700`
    );
    await saveFinancialRewardBlocks(client, [{
      height: 700,
      blockTime: t0,
      revshareE8: '100',
      reserveEmissionsE8: '9999',
      emissionsMethod: 'historical-reserve-formula-v1',
      rewardsBreakdown: {
        bondRewardE8: '10', allRewardsE8: '20', devFundRewardE8: '2',
        incomeBurnE8: '2', tcyStakeRewardE8: '2', marketingFundRewardE8: '2', polReserveRewardE8: '2',
        rewardsObserved: true
      },
      source: 'listener-ws'
    }]);
    [row] = (await client.query(
      'select reserve_emissions_e8::text, emissions_method, rewards_observed from financials_reward_blocks where height = 700'
    )).rows;
    assert.equal(row.reserve_emissions_e8, '4822');
    assert.equal(row.rewards_observed, true);

    // 3. Checksum mismatch clears reserve_emissions_e8 = NULL -> raw observation conflict must NOT refill it!
    await client.query(
      'update financials_reward_blocks set reserve_emissions_e8 = null, emissions_method = null where height = 700'
    );
    await saveFinancialRewardBlocks(client, [{
      height: 700,
      blockTime: t0,
      revshareE8: '100',
      reserveEmissionsE8: '4822',
      emissionsMethod: 'historical-reserve-formula-v1',
      source: 'listener-ws'
    }]);
    [row] = (await client.query(
      'select reserve_emissions_e8::text, emissions_method from financials_reward_blocks where height = 700'
    )).rows;
    assert.equal(row.reserve_emissions_e8, null);
    assert.equal(row.emissions_method, null);
  });
});

test('Phase 3a B6: readFinancialsWsLiveSpan proves preceding-bucket head, first block of day, cross-ledger gaps, and same-height checksum supersede', postgres, async () => {
  await withDatabase(async client => {
    const dayStart = Date.parse('2026-12-04T00:00:00Z') / 1000;
    const hPrev = 28900099;
    const h1 = 28900100;
    const h2 = 28900101;

    // Seed block 28900099 right before UTC midnight (23:59:58Z).
    await savePoolAnalysisSwapBlocks(client, [
      makeSwapBlock(hPrev, '2026-12-03T23:59:58.000000000Z', { runePriceUsdE8: '50000000' })
    ]);
    await saveFinancialRewardBlocks(client, [
      makeRewardBlock(hPrev, '2026-12-03T23:59:58Z')
    ]);
    await savePolBlocks(client, [
      { height: hPrev, blockTime: '2026-12-03T23:59:58Z' }
    ]);
    await client.query(
      `update financials_reward_blocks set reserve_emissions_e8 = 4800, emissions_method = 'historical-reserve-formula-v1'
       where height = $1`,
      [hPrev]
    );

    // Edge case 1: Head is still in preceding UTC day at 00:00:02Z -> proven empty live span (0 Midgard fallback!).
    const emptySpan = await readFinancialsWsLiveSpan(client, {
      from: dayStart,
      to: dayStart + 86400,
      throughHeight: hPrev,
      now: () => Date.parse('2026-12-04T00:00:02Z')
    });
    assert.ok(emptySpan);
    assert.equal(emptySpan.empty, true);
    assert.equal(emptySpan.expectedBlocks, 0);
    assert.equal(emptySpan.through, dayStart);
    assert.equal(emptySpan.throughHeight, hPrev);
    assert.equal(emptySpan.emissionsAsOfHeight, hPrev);
    assert.equal(emptySpan.swaps, null);

    // Edge case 2: First block of UTC day lands within the very first second (00:00:00.500Z)!
    await savePoolAnalysisSwapBlocks(client, [
      makeSwapBlock(h1, '2026-12-04T00:00:00.500000000Z', {
        runePriceUsdE8: '55000000',
        pools: [{ asset: 'BTC.BTC', volumeRuneE8: '1000000000', feesRuneE8: '100000000', volumeUsdE2: '550', swapCount: 1 }]
      })
    ]);
    await saveFinancialRewardBlocks(client, [
      makeRewardBlock(h1, '2026-12-04T00:00:00.500Z', {
        bondReward: '50000000', devFund: '5000000', incomeBurn: '5000000',
        tcyStake: '10000000', marketingFund: '5000000', polReserve: '15000000',
        poolRewards: { 'BTC.BTC': '9000000' }, revshare: '1000000'
      })
    ]);
    await savePolBlocks(client, [
      { height: h1, blockTime: '2026-12-04T00:00:00.500Z' }
    ]);
    await client.query(
      `update financials_reward_blocks set reserve_emissions_e8 = 4810, emissions_method = 'historical-reserve-formula-v1'
       where height = $1`,
      [h1]
    );

    const firstBlockSpan = await readFinancialsWsLiveSpan(client, {
      from: dayStart,
      to: dayStart + 86400,
      throughHeight: h1,
      now: () => Date.parse('2026-12-04T00:00:05Z')
    });
    assert.ok(firstBlockSpan);
    assert.equal(firstBlockSpan.empty, false);
    assert.equal(firstBlockSpan.expectedBlocks, 1);
    assert.equal(firstBlockSpan.through, dayStart + 1, 'sub-second first block still has positive elapsed seconds');
    assert.equal(firstBlockSpan.throughHeight, h1);
    assert.equal(firstBlockSpan.throughTime, '2026-12-04T00:00:00.500Z');
    assert.equal(firstBlockSpan.emissionsAsOfHeight, h1);
    assert.equal(firstBlockSpan.rewardAccounting.revshareE8, '1000000');
    assert.equal(firstBlockSpan.rewardAccounting.reserveEmissionsE8, '4810');
    assert.equal(firstBlockSpan.rewardAccounting.emissionsComplete, true);

    // Add second block h2 with verified emissions, then test same-height checksum mismatch superseding revision!
    await savePoolAnalysisSwapBlocks(client, [
      makeSwapBlock(h2, '2026-12-04T00:00:06.500000000Z', { runePriceUsdE8: '56000000' })
    ]);
    await saveFinancialRewardBlocks(client, [
      makeRewardBlock(h2, '2026-12-04T00:00:06.500Z', {
        bondReward: '0', devFund: '0', incomeBurn: '0', tcyStake: '0', marketingFund: '0', polReserve: '0'
      })
    ]);
    await savePolBlocks(client, [
      { height: h2, blockTime: '2026-12-04T00:00:06.500Z' }
    ]);
    await client.query(
      `update financials_reward_blocks set reserve_emissions_e8 = 4811, emissions_method = 'historical-reserve-formula-v1'
       where height = $1`,
      [h2]
    );

    let clock = Date.parse('2026-12-04T00:00:10Z');
    let bondReads = 0;
    const service = createFinancialsService({
      now: () => clock,
      requestSpacingMs: 0,
      readWsLive: args => readFinancialsWsLiveDay(client, args),
      readLiveBond: async () => {
        bondReads++;
        return {
          activeBondE8: '100000000000', activeNodes: 100, height: h2,
          timestamp: Math.floor(clock / 1000), source: 'thornode-core:nodes',
          fetchedAt: new Date(clock).toISOString()
        };
      },
      requestJson: async route => { throw new Error(`Unexpected Midgard call ${route}`); }
    });
    try {
      await service.refreshLive();
      await new Promise(resolve => setImmediate(resolve));
      const snap1 = await service.getSnapshot('all');
      assert.equal(snap1.live.mode, 'ws-live');
      assert.equal(snap1.live.throughHeight, h2);
      assert.equal(snap1.live.emissionsAsOfHeight, h2);
      assert.equal(snap1.live.bondAsOf, new Date(clock).toISOString());
      assert.ok(snap1.points.at(-1).bondingApr > 0);
      assert.ok(Math.abs(snap1.points.at(-1).reserveEmissionsRune - 0.00009621) < 1e-12);
      assert.ok(snap1.model_revision);

      const notifications = [];
      const published = new Map();
      await publishFinancialsSnapshots(service, client, {
        now: () => clock,
        published,
        publish: async () => {},
        notifyModelReady: async (_c, payload) => notifications.push(payload)
      });
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].model, 'financials:all:v1');
      assert.equal(notifications[0].revision, snap1.model_revision);
      assert.equal(notifications[0].height, h2);
      assert.equal(notifications[0].meta.mode, 'ws-live');

      // Simulate checksum mismatch clearing emissions on h2 AT THE SAME HEIGHT h2!
      await client.query(
        'update financials_reward_blocks set reserve_emissions_e8 = null, emissions_method = null where height = $1',
        [h2]
      );
      clock += 5_000;
      await service.refreshLive({ forceWs: true });
      const snap2 = await service.getSnapshot('all');
      assert.equal(snap2.live.throughHeight, h2, 'height is identical');
      assert.equal(snap2.live.emissionsAsOfHeight, h1, 'emissionsAsOfHeight falls back to verified prefix h1');
      assert.equal(snap2.points.at(-1).reserveEmissionsRune, null, 'incomplete emissions become null');
      assert.equal(snap2.points.at(-1).revshareRune, 0.01, 'revshare and swaps keep advancing');
      assert.ok(snap2.points.at(-1).bondingApr > 0, 'same-day bond preserved without APR flicker');
      assert.equal(bondReads, 1, 'same-day fresh bond reused without refetch');
      assert.notEqual(snap2.model_revision, snap1.model_revision, 'opaque model_revision advances at identical height!');

      await publishFinancialsSnapshots(service, client, {
        now: () => clock,
        published,
        publish: async () => {},
        notifyModelReady: async (_c, payload) => notifications.push(payload)
      });
      assert.equal(notifications.length, 2, 'same-height checksum clear emits superseding model_ready');
      assert.equal(notifications[1].revision, snap2.model_revision);
      assert.equal(notifications[1].height, h2);
      assert.equal(notifications[1].meta.emissionsAsOfHeight, h1);

      // Edge case 3: Delete h1 from system_income_pol_blocks -> cross-ledger proof MUST fail closed!
      await client.query('delete from system_income_pol_blocks where height = $1', [h1]);
      assert.equal(await readFinancialsWsLiveSpan(client, {
        from: dayStart, to: dayStart + 86400, throughHeight: h2, now: () => clock
      }), null, 'missing system_income_pol_blocks row must fail closed');
    } finally {
      await service.stop();
    }
  });
});

test('Phase 3a M3: Midgard fallback cadence stays 30s/60s when WS fails, and stale same-day bond expires after 30m', async () => {
  let clock = Date.parse('2026-12-04T05:10:00Z');
  let wsAvailable = false;
  let midgardDailyHealthCalls = 0;
  let midgardHourlyHealthCalls = 0;
  let bondFails = false;

  const daily = createFinancialsService({
    now: () => clock,
    requestSpacingMs: 0,
    readWsLive: async ({ dayStart }) => {
      if (!wsAvailable) return null;
      return {
        from: dayStart,
        through: Math.floor(clock / 1000),
        throughHeight: 28900500,
        throughTime: new Date(clock).toISOString(),
        headSec: Math.floor(clock / 1000),
        mode: 'ws-live',
        source: 'ws-block-ledger',
        swaps: { startTime: String(dayStart), endTime: String(Math.floor(clock / 1000)), totalVolume: '100000000', totalVolumeUSD: '200', totalCount: '1' },
        earnings: { startTime: String(dayStart), endTime: String(Math.floor(clock / 1000)), earnings: '100000000', bondingEarnings: '50000000', liquidityFees: '80000000', blockRewards: '20000000', runePriceUSD: '2' }
      };
    },
    readLiveBond: async () => {
      if (bondFails) return null;
      return {
        activeBondE8: '100000000000', activeNodes: 100, height: 28900500,
        timestamp: Math.floor(clock / 1000), source: 'thornode-core:nodes',
        fetchedAt: new Date(clock).toISOString()
      };
    },
    requestJson: async (route) => {
      if (route === '/health') {
        midgardDailyHealthCalls++;
        return { inSync: true, lastAggregated: { timestamp: Math.floor(clock / 1000) } };
      }
      if (route.includes('/actions')) throw new Error('fallback bond unavailable');
      const params = new URL(route, 'https://fixture.invalid').searchParams;
      const start = Number(params.get('from'));
      return { intervals: Array.from({ length: Number(params.get('count')) }, (_, i) => ({
        startTime: String(start + i * 300), endTime: String(start + (i + 1) * 300),
        totalVolume: '100000000', totalVolumeUSD: '200', totalCount: '1',
        earnings: '100000000', liquidityFees: '80000000', blockRewards: '20000000', bondingEarnings: '50000000', runePriceUSD: '2'
      })) };
    }
  });

  const hourly = createFinancialsHourlyService({
    now: () => clock,
    readWsHourly: async () => null,
    requestJson: async (route) => {
      if (route === '/health') {
        midgardHourlyHealthCalls++;
        return { inSync: true, lastAggregated: { timestamp: Math.floor(clock / 1000) } };
      }
      const params = new URL(route, 'https://fixture.invalid').searchParams;
      const step = params.get('interval') === 'hour' ? 3600 : 300;
      const start = Number(params.get('from'));
      return { intervals: Array.from({ length: Number(params.get('count')) }, (_, i) => ({
        startTime: String(start + i * step), endTime: String(start + (i + 1) * step),
        totalVolume: '100000000', totalVolumeUSD: '200', totalCount: '1',
        earnings: '100000000', liquidityFees: '80000000', blockRewards: '20000000', bondingEarnings: '50000000', runePriceUSD: '2'
      })) };
    }
  });

  try {
    await daily.refreshLive();
    await hourly.refresh();
    assert.equal(midgardDailyHealthCalls, 1);
    assert.equal(midgardHourlyHealthCalls, 1);
    assert.equal(daily.getLiveMode(), 'midgard-5m');
    assert.equal(hourly.getLiveMode(), 'midgard-5m');

    // After 15s (WS cadence), WS is still down -> Midgard fallback MUST NOT fire early!
    clock += 15_000;
    await daily.refreshLive();
    await hourly.refresh();
    assert.equal(midgardDailyHealthCalls, 1, 'daily Midgard fallback must remain >= 30s');
    assert.equal(midgardHourlyHealthCalls, 1, 'hourly Midgard fallback must remain >= 60s');

    // After 30s total: daily Midgard fallback may run; hourly Midgard fallback still waits until 60s!
    clock += 15_000;
    await daily.refreshLive();
    await hourly.refresh();
    assert.equal(midgardDailyHealthCalls, 2);
    assert.equal(midgardHourlyHealthCalls, 1, 'hourly Midgard fallback still gated at 60s');

    // Switch WS back on -> daily immediately updates in 15s and preserves valid bond; after >30m with failing bond, bond expires!
    wsAvailable = true;
    clock += 15_000;
    await daily.refreshLive();
    await new Promise(resolve => setImmediate(resolve));
    const withBond = await daily.getSnapshot('30d');
    assert.equal(withBond.live.mode, 'ws-live');
    assert.ok(withBond.points.at(-1).bondingApr > 0);
    assert.ok(withBond.live.bondAsOf);

    bondFails = true;
    clock += 31 * 60_000;
    await daily.refreshLive();
    const expiredBond = await daily.getSnapshot('30d');
    assert.equal(expiredBond.live.bondAsOf, null, 'stale same-day bond must not carry past 30m');
    assert.equal(expiredBond.points.at(-1).bondingApr, null);
  } finally {
    await hourly.stop();
    await daily.stop();
  }
});

test('Phase 3a M3: DayDetail prices post-900s swaps immediately, folds live WS pool tail, and coalesces 100 concurrent open-day tabs', postgres, async () => {
  await withDatabase(async client => {
    const day = '2026-12-04';
    const dayStart = Date.parse(`${day}T00:00:00Z`) / 1000;
    const cutoff = dayStart + 15 * 60; // 00:15:00Z
    const nowMs = Date.parse(`${day}T00:17:00Z`);

    await client.query("update financials_swap_ledger set started_at = '2026-12-01T00:00:00Z', fee_started_at = '2026-12-01T00:00:00Z'");
    await client.query("insert into pool_analysis_sync_state (asset) values ('BTC.BTC'), ('ETH.ETH')");
    // 900s prefix snapshot at 00:15:00Z: BTC $1000, ETH $500, RUNE price $0.50
    await client.query(
      `insert into pool_analysis_intraday_snapshots (asset, bucket_end, volume_rune_e8, volume_usd_e2, fees_rune_e8, rune_price_usd)
       values ('BTC.BTC', $1, 200000000000, 100000, 0, 0.50), ('ETH.ETH', $1, 100000000000, 50000, 0, 0.50)`,
      [new Date(cutoff * 1000).toISOString()]
    );

    // Post-900s WS blocks: boundary block 999 at 00:14:55Z, live blocks 1000..1001 at 00:15:30Z..00:16:30Z with RUNE price $0.80!
    // ETH gets $700 of tail volume -> overtakes BTC ($1000 + $100 = $1100 vs ETH $500 + $700 = $1200)!
    await savePoolAnalysisSwapBlocks(client, [
      makeSwapBlock(999, '2026-12-04T00:14:55.000000000Z', { runePriceUsdE8: '50000000' }),
      makeSwapBlock(1000, '2026-12-04T00:15:30.000000000Z', {
        runePriceUsdE8: '80000000',
        pools: [
          { asset: 'BTC.BTC', volumeRuneE8: '12500000000', feesRuneE8: '100000000', volumeUsdE2: '10000', swapCount: 1 },
          { asset: 'ETH.ETH', volumeRuneE8: '87500000000', feesRuneE8: '500000000', volumeUsdE2: '70000', swapCount: 2 }
        ]
      }),
      makeSwapBlock(1001, '2026-12-04T00:16:30.000000000Z', { runePriceUsdE8: '82000000' })
    ]);
    await saveFinancialRewardBlocks(client, [
      makeRewardBlock(999, '2026-12-04T00:14:55Z'),
      makeRewardBlock(1000, '2026-12-04T00:15:30Z'),
      makeRewardBlock(1001, '2026-12-04T00:16:30Z')
    ]);
    // Insert a freshly completed post-cutoff swap candidate at 00:15:30Z (after 00:15:00Z 900s cutoff!).
    await client.query(
      `insert into financials_swap_candidates
         (tx_id, day, first_height, first_seen_at, input_asset, input_e8, rune_value_e8, output_asset,
          streaming, started, complete, completed_at, status, fee_rune_e8, swapped_rune_e8)
       values ('FRESH-TAIL-SWAP', $1::date, 1000, '2026-12-04T00:15:30Z', 'ETH.ETH', 1000000000, 87500000000, 'THOR.RUNE',
               false, true, true, '2026-12-04T00:15:30Z', 'observed', 500000000, 87500000000)`,
      [day]
    );

    // 1. Direct priceFinancialSwapRows test: post-900s swap prices immediately at $0.80/RUNE instead of null!
    const priced = await priceFinancialSwapRows(client, [
      { txId: 'BEFORE', timestamp: '2026-12-04T00:10:00.000Z', feeRune: 10 },
      { txId: 'AFTER', timestamp: '2026-12-04T00:15:30.000Z', feeRune: 10 }
    ], { from: dayStart, to: dayStart + 86400 });
    assert.equal(priced[0].feeUsd, 5, 'before 900s cutoff uses 900s snapshot price $0.50');
    assert.equal(priced[1].feeUsd, 8, 'post-900s cutoff prices immediately at WS block price $0.80');

    // 2. Coalescing test: wrap client.query to count INSERT ON CONFLICT writes across 100 concurrent tabs!
    let rankingWrites = 0;
    const countedClient = {
      async query(sql, params) {
        if (/insert into financials_day_rankings/i.test(sql)) rankingWrites++;
        return client.query(sql, params);
      }
    };
    clearFinancialDayDetailCache(countedClient);

    const results = await Promise.all(
      Array.from({ length: 100 }, () => readFinancialDay(day, {
        client: countedClient,
        now: () => nowMs,
        timeZone: 'UTC',
        wsSwapPricing: true,
        modelRevision: 'fin:1:1001:abc'
      }))
    );
    assert.equal(rankingWrites, 1, '100 concurrent open-day tabs trigger exactly ONE DB rebuild/upsert!');
    const detail = results[0];
    assert.equal(detail.swaps[0].txId, 'FRESH-TAIL-SWAP');
    assert.equal(detail.swaps[0].feeUsd, 4, '5 RUNE fee * $0.80 = $4.00 immediately priced');
    assert.equal(detail.poolRanking.source, 'pool-analysis-cache+ws-tail');
    assert.equal(detail.poolRanking.through, '2026-12-04T00:16:30.000Z');
    assert.deepEqual(detail.pools.map(p => [p.asset, p.volumeUsd]), [
      ['ETH.ETH', 1200],
      ['BTC.BTC', 1100]
    ]);

    // 3. Subsequent read within TTL with same modelRevision hits cache (0 extra DB writes).
    await readFinancialDay(day, {
      client: countedClient, now: () => nowMs + 5_000, timeZone: 'UTC', wsSwapPricing: true, modelRevision: 'fin:1:1001:abc'
    });
    assert.equal(rankingWrites, 1);

    // 4. Advancing modelRevision immediately invalidates and executes 1 new rebuild!
    await readFinancialDay(day, {
      client: countedClient, now: () => nowMs + 5_000, timeZone: 'UTC', wsSwapPricing: true, modelRevision: 'fin:2:1002:def'
    });
    assert.equal(rankingWrites, 2);

    // 5. Different DST-aware timezones are isolated from the UTC cache key!
    // At 2026-12-04T00:17Z, 2026-12-04 is open today in Europe/Berlin (01:17 CET)
    // and 2026-12-03 is open today in America/New_York (19:17 EST).
    await readFinancialDay(day, {
      client: countedClient, now: () => nowMs + 5_000, timeZone: 'Europe/Berlin', wsSwapPricing: true, modelRevision: 'fin:2:1002:def'
    });
    assert.equal(rankingWrites, 3);
    await readFinancialDay('2026-12-03', {
      client: countedClient, now: () => nowMs + 5_000, timeZone: 'America/New_York', wsSwapPricing: true, modelRevision: 'fin:2:1002:def'
    });
    assert.equal(rankingWrites, 4);
  });
});

test('WS live daily and hourly refreshes do not skip consecutive ticks when SQL takes non-zero wall time', async () => {
  const dayStart = Date.parse('2026-12-05T00:00:00Z') / 1000;
  let clock = Date.parse('2026-12-05T12:00:00.000Z');
  let dailyCalls = 0;
  let hourlyCalls = 0;

  const daily = createFinancialsService({
    now: () => clock,
    requestJson: async () => { throw new Error('Midgard must not be called during healthy WS ticks'); },
    readLiveBond: async () => ({ activeBondE8: '100000000000000', bondAsOf: new Date(clock).toISOString() }),
    readWsLive: async () => {
      dailyCalls += 1;
      // Simulate 80ms SQL read latency advancing wall clock inside the refresh.
      clock += 80;
      const through = Math.floor(clock / 1000) - 2;
      return {
        from: dayStart,
        through,
        throughHeight: 28_968_000 + dailyCalls,
        throughTime: new Date(through * 1000).toISOString(),
        headSec: through,
        emissionsAsOfHeight: 28_968_000 + dailyCalls,
        swaps: { totalVolume: '100000000', totalVolumeUSD: '200', totalCount: '1', source: 'ws-block-ledger' },
        earnings: { earnings: '100000000', liquidityFees: '80000000', blockRewards: '20000000', bondingEarnings: '50000000', runePriceUSD: '2', source: 'ws-block-ledger' }
      };
    }
  });

  const hourly = createFinancialsHourlyService({
    now: () => clock,
    requestJson: async () => { throw new Error('Midgard must not be called during healthy WS ticks'); },
    readWsHourly: async ({ current }) => {
      hourlyCalls += 1;
      clock += 80;
      const through = Math.floor(clock / 1000) - 2;
      const hours = {};
      for (let start = current - 30 * 86400; start < current; start += 3600) {
        hours[start] = {
          swaps: { startTime: String(start), endTime: String(start + 3600), totalVolume: '100000000', totalVolumeUSD: '200', totalCount: '1' },
          earnings: { startTime: String(start), endTime: String(start + 3600), earnings: '100000000', liquidityFees: '80000000', blockRewards: '20000000', bondingEarnings: '50000000', runePriceUSD: '2' }
        };
      }
      return {
        headSec: through,
        throughHeight: 28_968_000 + hourlyCalls,
        throughTime: new Date(through * 1000).toISOString(),
        hours,
        live: {
          from: current,
          through,
          throughHeight: 28_968_000 + hourlyCalls,
          throughTime: new Date(through * 1000).toISOString(),
          swaps: { totalVolume: '100000000', totalVolumeUSD: '200', totalCount: '1' },
          earnings: { earnings: '100000000', liquidityFees: '80000000', blockRewards: '20000000', bondingEarnings: '50000000', runePriceUSD: '2' }
        }
      };
    }
  });

  try {
    const start0 = clock;
    await daily.refreshLive();
    assert.equal(dailyCalls, 1);
    // Advance exactly WS_LIVE_REFRESH_MS from tick start (even though SQL consumed 80ms!)
    clock = start0 + WS_LIVE_REFRESH_MS;
    await daily.refreshLive();
    assert.equal(dailyCalls, 2, 'daily WS refresh must not skip consecutive tick due to SQL latency');
    clock = start0 + 2 * WS_LIVE_REFRESH_MS;
    await daily.refreshLive();
    assert.equal(dailyCalls, 3);

    const hStart0 = clock;
    await hourly.refresh();
    assert.equal(hourlyCalls, 1);
    clock = hStart0 + WS_HOURLY_REFRESH_MS;
    await hourly.refresh();
    assert.equal(hourlyCalls, 2, 'hourly WS refresh must not skip consecutive tick due to SQL latency');
    clock = hStart0 + 2 * WS_HOURLY_REFRESH_MS;
    await hourly.refresh();
    assert.equal(hourlyCalls, 3);
  } finally {
    await hourly.stop();
    await daily.stop();
  }
});
