import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EXECUTED_LEG_VOLUME_BASIS,
  buildAffiliateTransactionRows,
  buildAffiliateLegVolumeSeries,
  getAffiliateActionLegCount,
  getAffiliateActionLegVolumeUsd,
  getAffiliateActionRouteVolumeUsd
} from '../../shared/dynamic-fees/affiliate-volume.js';
import { TtlSingleFlightCache } from '../src/lib/ttl-cache.js';

process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:1/test';
const { handleDynamicFeeAffiliateVolume } = await import('../src/handlers/dynamic-fee-affiliate-volume.js');

const DAY_SECONDS = 24 * 60 * 60;
const DAY_START = Date.parse('2026-06-28T00:00:00Z') / 1000;

function swapAction({
  txId = 'TX-1',
  timestamp = DAY_START + 60,
  height = 100,
  lastHeight = height,
  amount = '10000000000',
  priceUsd = '2',
  sourceAsset = 'BTC.BTC',
  targetAsset = 'ETH.ETH',
  pools = ['BTC.BTC', 'ETH.ETH'],
  liquidityFee = '250000000'
} = {}) {
  return {
    date: String(BigInt(timestamp) * 1_000_000_000n),
    height: String(height),
    in: [{ txID: txId, coins: [{ amount, asset: sourceAsset }] }],
    out: [{ coins: [{ amount: '1', asset: targetAsset }] }],
    pools,
    status: 'success',
    metadata: {
      swap: {
        inPriceUSD: priceUsd,
        isStreamingSwap: lastHeight > height,
        liquidityFee,
        swapSlip: '20',
        streamingSwapMeta: { lastHeight: String(lastHeight) }
      }
    }
  };
}

test('affiliate volume distinguishes route notional from canonical executed-leg volume', () => {
  const doubleSwap = swapAction();
  const singleSwap = swapAction({
    timestamp: DAY_START + 120,
    amount: '5000000000',
    priceUsd: '3',
    sourceAsset: 'THOR.RUNE',
    targetAsset: 'BTC.BTC',
    pools: ['BTC.BTC']
  });

  assert.equal(getAffiliateActionRouteVolumeUsd(doubleSwap), 200);
  assert.equal(getAffiliateActionLegCount(doubleSwap), 2);
  assert.equal(getAffiliateActionLegVolumeUsd(doubleSwap), 400);
  assert.equal(getAffiliateActionRouteVolumeUsd(singleSwap), 150);
  assert.equal(getAffiliateActionLegCount(singleSwap), 1);
  assert.equal(getAffiliateActionLegVolumeUsd(singleSwap), 150);

  const points = buildAffiliateLegVolumeSeries([doubleSwap, singleSwap], {
    fromTimestamp: DAY_START,
    toTimestamp: DAY_START + 2 * DAY_SECONDS
  });

  assert.equal(points.length, 2);
  assert.deepEqual(points[0], {
    startTime: String(DAY_START),
    endTime: String(DAY_START + DAY_SECONDS),
    legVolumeUsd: 550,
    routeVolumeUsd: 350,
    routeCount: 2,
    executedLegCount: 3,
    volumeBasis: EXECUTED_LEG_VOLUME_BASIS
  });
  assert.equal(points[1].legVolumeUsd, 0);
  assert.equal(points[1].routeVolumeUsd, 0);
});

test('affiliate transaction rows expose chart-compatible volume and sort largest first', () => {
  const rows = buildAffiliateTransactionRows([
    swapAction({
      txId: 'SMALL',
      timestamp: DAY_START + 120,
      amount: '1000000000',
      priceUsd: '2',
      pools: ['BTC.BTC']
    }),
    swapAction({
      txId: 'LARGE',
      timestamp: DAY_START + 60,
      lastHeight: 105
    }),
    swapAction({
      txId: 'OUTSIDE',
      timestamp: DAY_START + DAY_SECONDS
    })
  ], {
    fromTimestamp: DAY_START,
    toTimestamp: DAY_START + DAY_SECONDS
  });

  assert.deepEqual(rows.map((row) => row.txId), ['LARGE', 'SMALL']);
  assert.equal(rows[0].routeVolumeUsd, 200);
  assert.equal(rows[0].volumeUsd, 400);
  assert.equal(rows[0].executedLegCount, 2);
  assert.equal(rows[0].liquidityFeeRune, 2.5);
  assert.equal(rows[0].streaming, true);
  assert.equal(rows[0].endHeight, 105);
  assert.equal(rows[0].volumeBasis, EXECUTED_LEG_VOLUME_BASIS);
});

test('handleDynamicFeeAffiliateVolume enforces snapshot allowlist and existing-DB fallback before enqueueing', async () => {
  let reads = 0;
  const fakeClient = { query: async () => ({ rows: [] }), release() {} };
  const baseOpts = () => ({
    getClient: async () => fakeClient,
    requestCache: new TtlSingleFlightCache({ ttlMs: 3000 }),
    nowMs: (DAY_START + DAY_SECONDS) * 1000,
    readAffiliateVolume: async (_client, params) => {
      reads += 1;
      return { affiliate: params.affiliate.toLowerCase(), partial: false, points: [] };
    }
  });

  const unknownUrl = new URL('http://127.0.0.1/dynamic-fee-affiliate-volume?affiliate=attacker&days=7');
  const notFound = await handleDynamicFeeAffiliateVolume({}, unknownUrl, {
    ...baseOpts(),
    loadAllowlist: async () => ({ affiliates: new Set(['ss']) }),
    hasExistingAffiliateRows: async () => false
  });
  assert.equal(notFound.status, 404);
  assert.equal(reads, 0);

  const warming = await handleDynamicFeeAffiliateVolume({}, unknownUrl, {
    ...baseOpts(),
    loadAllowlist: async () => null,
    hasExistingAffiliateRows: async () => false
  });
  assert.equal(warming.status, 503);
  assert.equal(reads, 0);

  const legacyAllowed = await handleDynamicFeeAffiliateVolume({}, unknownUrl, {
    ...baseOpts(),
    loadAllowlist: async () => ({ affiliates: new Set(['ss']) }),
    hasExistingAffiliateRows: async () => true
  });
  assert.equal(legacyAllowed.status, 200);
  assert.equal(reads, 1);

  const knownUrl = new URL('http://127.0.0.1/dynamic-fee-affiliate-volume?affiliate=SS&days=7');
  const known = await handleDynamicFeeAffiliateVolume({}, knownUrl, {
    ...baseOpts(),
    loadAllowlist: async () => ({ affiliates: new Set(['ss']) }),
    hasExistingAffiliateRows: async () => false
  });
  assert.equal(known.status, 200);
  assert.equal(reads, 2);
});
