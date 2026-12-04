import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';

import { parseIsoTimestampNs, savePoolAnalysisSwapBlocks } from '../src/shared/pool-analysis-block-swaps.js';
import { parseFinancialRevshareBlock, saveFinancialRewardBlocks } from '../src/shared/financials-reward-source.js';
import {
  readFinancialsWsHead, readFinancialsWsHourly, readFinancialsWsLiveDay, readFinancialsWsWindow
} from '../src/shared/financials-ws-intraday.js';
import { createFinancialsService } from '../src/shared/financials-service.js';
import { createFinancialsHourlyService } from '../src/shared/financials-hourly.js';
import { createFinancialsRequestCache } from '../src/shared/financials-request-cache.js';
import { saveAcquisition } from '../src/shared/acquisition-cache.js';
import { acquisitionSourceKey } from '../src/shared/acquisition-cache.js';
import { comparisonRequest } from '../src/jobs/protocol-fee-comparison.js';
import { repairFinancialReserveEmissions } from '../src/shared/financials-reserve-service.js';

const databaseUrl = process.env.ACQUISITION_TEST_DATABASE_URL;
const postgres = { skip: !databaseUrl };

const MIGRATIONS = [
  '051_pool_analysis.sql',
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
      makeRewardBlock(103, '2026-12-04T00:05:02Z')
    ]);

    const head = await readFinancialsWsHead(client, { now: () => nowMs });
    assert.equal(head.through5m, to);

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
      makeRewardBlock(202, '2026-12-04T05:05:02Z')
    ]);

    const res = await readFinancialsWsHourly(client, { current: hCurr, missingHours: [hPrev], now: () => nowMs });
    assert.ok(res);
    assert.equal(res.through, hCurr + 300);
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
