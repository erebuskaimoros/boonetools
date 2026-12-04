import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getRapidSwapAffiliateFromMemo,
  getRapidSwapDestinationAddressFromMemo,
  parseStreamingParamsFromMemo,
  isRapidSwapAction,
  normalizeRapidSwapHintAction,
  normalizeRapidSwapAction,
  rankRapidSwapsByUsd
} from '../shared/rapid-swaps/model.js';
import { getRapidSwapComparableVolumeUsd } from '../shared/rapid-swaps/volume.js';

test('parseStreamingParamsFromMemo reads explicit rapid streaming params', () => {
  const details = parseStreamingParamsFromMemo('=:ETH.ETH:0xabc:2000000000/0/5');

  assert.deepEqual(details, {
    limit: '2000000000',
    interval: 0,
    quantity: 5,
    hasStreamingParams: true
  });
});

test('parseStreamingParamsFromMemo handles empty limit swaps', () => {
  const details = parseStreamingParamsFromMemo('=:ETH.ETH:0xabc:/1/1');

  assert.deepEqual(details, {
    limit: '',
    interval: 1,
    quantity: 1,
    hasStreamingParams: true
  });
});

test('isRapidSwapAction prefers streaming metadata when present', () => {
  const action = {
    status: 'success',
    height: '100',
    metadata: {
      swap: {
        memo: '=:BTC.BTC:bc1qexample:1000/5/4',
        streamingSwapMeta: {
          interval: '0',
          quantity: '4',
          count: '4',
          lastHeight: '101'
        }
      }
    }
  };

  // 4 subs in 2 blocks → truly rapid
  assert.equal(isRapidSwapAction(action), true);
});

test('isRapidSwapAction falls back to memo parsing', () => {
  const action = {
    status: 'success',
    metadata: {
      swap: {
        memo: '=:BTC.BTC:bc1qexample:1000/0/4'
      }
    }
  };

  // No height data → blocks_used=0, filter not applied
  assert.equal(isRapidSwapAction(action), true);
});

test('isRapidSwapAction rejects when subs <= blocks (interval=1 streaming)', () => {
  const action = {
    status: 'success',
    height: '100',
    metadata: {
      swap: {
        memo: '=:ETH.ETH:0xabc:0/0/5',
        streamingSwapMeta: {
          interval: '0',
          quantity: '5',
          count: '5',
          lastHeight: '104'
        }
      }
    }
  };

  // 5 subs in 5 blocks → one sub per block → not rapid
  assert.equal(isRapidSwapAction(action), false);
});

test('isRapidSwapAction accepts when subs > blocks (truly rapid)', () => {
  const action = {
    status: 'success',
    height: '100',
    metadata: {
      swap: {
        memo: '=:ETH.ETH:0xabc:0/0/10',
        streamingSwapMeta: {
          interval: '0',
          quantity: '10',
          count: '10',
          lastHeight: '102'
        }
      }
    }
  };

  // 10 subs in 3 blocks → truly rapid
  assert.equal(isRapidSwapAction(action), true);
});

test('normalizeRapidSwapAction extracts the recorded row shape', () => {
  const action = {
    date: '1773955124578368377',
    height: '100',
    status: 'success',
    txType: 'swap',
    in: [
      {
        address: 'bc1source',
        txID: 'ABC123',
        coins: [
          {
            asset: 'BTC.BTC',
            amount: '100000000'
          }
        ]
      }
    ],
    out: [
      {
        address: '0xdestination',
        coins: [
          {
            asset: 'ETH.ETH',
            amount: '200000000'
          }
        ]
      }
    ],
    metadata: {
      swap: {
        memo: '=:ETH.ETH:0xdestination:2000000000/0/5',
        liquidityFee: '12345',
        swapSlip: '42',
        streamingSwapMeta: {
          interval: '0',
          quantity: '5',
          count: '5',
          lastHeight: '101'
        }
      }
    }
  };

  const row = normalizeRapidSwapAction(action, {
    observedAt: '2026-03-19T20:00:00.000Z',
    priceIndex: {
      prices: new Map([
        ['BTC.BTC', 80000],
        ['ETH.ETH', 2000]
      ])
    }
  });

  assert.equal(row.tx_id, 'ABC123');
  assert.equal(row.source_asset, 'BTC.BTC');
  assert.equal(row.target_asset, 'ETH.ETH');
  assert.equal(row.streaming_interval, 0);
  assert.equal(row.streaming_quantity, 5);
  assert.equal(row.streaming_count, 5);
  assert.equal(row.input_estimated_usd, 80000);
  assert.equal(row.output_estimated_usd, 4000);
  assert.equal(row.comparable_volume_usd, 84000);
  assert.equal(row.destination_address, '0xdestination');
});

test('normalizeRapidSwapHintAction builds a rapid swap row from listener hints and a thornode tx', () => {
  const row = normalizeRapidSwapHintAction({
    tx_id: 'ABC123',
    deposit: '100000000 BTC.BTC',
    in: '95000000 BTC.BTC',
    out: '200000000 ETH.ETH',
    last_height: 104,
    raw_hint: {
      interval: 0,
      quantity: 10,
      count: 10
    }
  }, {
    consensus_height: 100,
    observed_tx: {
      tx: {
        id: 'ABC123',
        from_address: 'bc1source',
        memo: '=:ETH.ETH:0xdestination:0/0/5',
        coins: [
          {
            asset: 'BTC.BTC',
            amount: '100000000'
          }
        ]
      }
    }
  }, {
    observedAt: '2026-03-19T20:00:00.000Z',
    priceIndex: {
      prices: new Map([
        ['BTC.BTC', 80000],
        ['ETH.ETH', 2000]
      ])
    }
  });

  assert.equal(row.tx_id, 'ABC123');
  assert.equal(row.action_height, 100);
  assert.equal(row.blocks_used, 5);
  assert.equal(row.source_asset, 'BTC.BTC');
  assert.equal(row.target_asset, 'ETH.ETH');
  assert.equal(row.input_amount_base, '95000000');
  assert.equal(row.output_amount_base, '200000000');
  assert.equal(row.input_estimated_usd, 76000);
  assert.equal(row.output_estimated_usd, 4000);
  assert.equal(row.streaming_quantity, 10);
  assert.equal(row.streaming_count, 10);
  assert.equal(row.destination_address, '0xdestination');
});

test('getRapidSwapComparableVolumeUsd uses two-leg volume for non-RUNE routes', () => {
  assert.equal(
    getRapidSwapComparableVolumeUsd({
      source_asset: 'BTC.BTC',
      target_asset: 'ETH.ETH',
      input_estimated_usd: 500,
      output_estimated_usd: 480
    }),
    980
  );

  assert.equal(
    getRapidSwapComparableVolumeUsd({
      source_asset: 'THOR.RUNE',
      target_asset: 'ETH.ETH',
      input_estimated_usd: 500,
      output_estimated_usd: 480
    }),
    500
  );
});

test('rankRapidSwapsByUsd sorts by comparable route volume and limits the result', () => {
  const rows = [
    {
      tx_id: 'small',
      source_asset: 'BTC.BTC',
      target_asset: 'ETH.ETH',
      input_estimated_usd: 100,
      output_estimated_usd: 90,
      action_date: '2026-03-19T20:00:00.000Z'
    },
    {
      tx_id: 'largest-route',
      source_asset: 'BTC.BTC',
      target_asset: 'ETH.ETH',
      input_estimated_usd: 400,
      output_estimated_usd: 350,
      action_date: '2026-03-19T19:00:00.000Z'
    },
    {
      tx_id: 'rune-pair',
      source_asset: 'THOR.RUNE',
      target_asset: 'ETH.ETH',
      input_estimated_usd: 500,
      output_estimated_usd: 490,
      action_date: '2026-03-19T18:00:00.000Z'
    }
  ];

  assert.deepEqual(
    rankRapidSwapsByUsd(rows, 2).map((row) => row.tx_id),
    ['largest-route', 'rune-pair']
  );
});

test('memo helpers extract affiliate codes and strip optional refund addresses from destination', () => {
  assert.equal(
    getRapidSwapDestinationAddressFromMemo('=:BTC.BTC:bc1dest/0xrefund:0/0/4:v0:50'),
    'bc1dest'
  );
  assert.equal(getRapidSwapAffiliateFromMemo('=:BTC.BTC:bc1dest:0/0/4:v0:50'), 'v0');
  assert.equal(getRapidSwapAffiliateFromMemo('=:e:0xabc:100/0/4:sto:0'), 'sto');
  assert.equal(getRapidSwapAffiliateFromMemo('=<:ETH.ETH:0xabc:100/0/5:t/v0:10/5'), 't/v0');
  assert.equal(getRapidSwapAffiliateFromMemo('=:ETH.ETH:0xabc:100/0/5'), '');
});

test('normalizeRapidSwapHintAction rejects 100%-refunded streaming swaps and preserves WS fees, slip, affiliate, and provenance', () => {
  const refunded = normalizeRapidSwapHintAction({
    tx_id: 'REFUNDED_1',
    deposit: '15000000 ZEC~ZEC',
    in: '0 ZEC~ZEC',
    out: '0 AVAX~AVAX',
    action_height: 100,
    last_height: 100,
    memo: '=:AVAX~AVAX:thor1dest:0/0/3',
    raw_hint: { interval: 0, quantity: 3, count: 3 }
  }, {}, { priceIndex: { prices: new Map([['ZEC.ZEC', 100], ['AVAX.AVAX', 10]]) } });
  assert.equal(refunded, null);

  const partialRapid = normalizeRapidSwapHintAction({
    tx_id: 'PARTIAL_1',
    source: 'ws',
    deposit: '15000000 ZEC~ZEC',
    in: '10000000 ZEC~ZEC',
    out: '99500000 AVAX~AVAX',
    net_out: '99000000 AVAX~AVAX',
    action_height: 100,
    last_height: 101,
    memo: '=:AVAX~AVAX:thor1dest/thor1refund:0/0/10:dx:50',
    source_address: 'thor1src',
    liquidity_fee_base: '39828474',
    swap_slip_bps: '22',
    raw_hint: { interval: 0, quantity: 10, count: 5 }
  }, {}, {
    actionDate: '2026-12-04T19:00:00.000Z',
    observedAt: '2026-12-04T19:00:06.000Z',
    priceIndex: { prices: new Map([['ZEC.ZEC', 100], ['AVAX.AVAX', 10]]) }
  });

  assert.ok(partialRapid);
  assert.equal(partialRapid.tx_id, 'PARTIAL_1');
  assert.equal(partialRapid.blocks_used, 2);
  assert.equal(partialRapid.streaming_count, 5);
  assert.equal(partialRapid.streaming_quantity, 10);
  assert.equal(partialRapid.affiliate, 'dx');
  assert.equal(partialRapid.destination_address, 'thor1dest');
  assert.equal(partialRapid.output_amount_base, '99000000');
  assert.equal(partialRapid.liquidity_fee_base, '39828474');
  assert.equal(partialRapid.swap_slip_bps, 22);
  assert.equal(partialRapid.action_date, '2026-12-04T19:00:00.000Z');
  assert.equal(partialRapid.raw_action.source, 'ws');
});
