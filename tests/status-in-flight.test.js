import assert from 'node:assert/strict';
import test from 'node:test';

import {
  advanceCompletedStreamingFallbackState,
  buildAssetUsdPriceMap,
  buildHaltsModel,
  buildInFlightAffiliateTooltip,
  buildInFlightModel,
  classifyOutboundMemo,
  parseInFlightAsset,
  priceAssetAmountUsd,
  resolveInFlightAffiliates
} from '../src/lib/status/in-flight.js';

test('parseInFlightAsset handles L1, trade, secured, synth, and contract addresses cleanly', () => {
  const l1Token = parseInFlightAsset('ETH.DAI-0X6B175474E89094C44DA98B954EEDEAC495271D0F');
  assert.equal(l1Token.kind, 'L1');
  assert.equal(l1Token.chain, 'ETH');
  assert.equal(l1Token.ticker, 'DAI');
  assert.equal(l1Token.label, 'ETH.DAI');
  assert.equal(l1Token.poolKey, 'ETH.DAI-0X6B175474E89094C44DA98B954EEDEAC495271D0F');

  const tradeToken = parseInFlightAsset('TRON~USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T');
  assert.equal(tradeToken.kind, 'TRADE');
  assert.equal(tradeToken.chain, 'TRON');
  assert.equal(tradeToken.ticker, 'USDT');
  assert.equal(tradeToken.label, 'TRON.USDT');
  assert.equal(tradeToken.poolKey, 'TRON.USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T');

  const securedToken = parseInFlightAsset('AVAX-USDC-0XB97EF9EF8734C71904D8002F8B6BC66DD9C48A6E');
  assert.equal(securedToken.kind, 'SECURED');
  assert.equal(securedToken.chain, 'AVAX');
  assert.equal(securedToken.ticker, 'USDC');
  assert.equal(securedToken.label, 'AVAX.USDC');
  assert.equal(securedToken.poolKey, 'AVAX.USDC-0XB97EF9EF8734C71904D8002F8B6BC66DD9C48A6E');

  const rune = parseInFlightAsset('THOR.RUNE');
  assert.equal(rune.label, 'RUNE');
  assert.equal(rune.poolKey, 'THOR.RUNE');

  const btc = parseInFlightAsset('BTC~BTC');
  assert.equal(btc.kind, 'TRADE');
  assert.equal(btc.label, 'BTC');
  assert.equal(btc.poolKey, 'BTC.BTC');

  const synth = parseInFlightAsset('ETH/ETH');
  assert.equal(synth.kind, 'SYNTH');
  assert.equal(synth.label, 'ETH');
  assert.equal(synth.poolKey, 'ETH.ETH');
});

test('priceAssetAmountUsd prices L1, trade, secured, and RUNE using pool map', () => {
  const priceMap = buildAssetUsdPriceMap(
    [
      { asset: 'BTC.BTC', asset_tor_price: '10000000000000' }, // $100,000
      { asset: 'AVAX.USDC-0XABC', asset_tor_price: '100000000' } // $1.00
    ],
    { rune_price_in_tor: '50000000' } // $0.50
  );

  assert.equal(priceAssetAmountUsd('BTC~BTC', '50000000', priceMap), 50_000);
  assert.equal(priceAssetAmountUsd('AVAX-USDC-0XABC', '25000000000', priceMap), 250);
  assert.equal(priceAssetAmountUsd('THOR.RUNE', '10000000000', priceMap), 50);
  assert.equal(priceAssetAmountUsd('UNKNOWN.FOO', '100000000', priceMap), null);
});

test('classifyOutboundMemo identifies standard THORChain memo prefixes', () => {
  assert.equal(classifyOutboundMemo('OUT:ABC123'), 'OUT');
  assert.equal(classifyOutboundMemo('REFUND:DEF456'), 'REFUND');
  assert.equal(classifyOutboundMemo('MIGRATE:29050000'), 'MIGRATE');
  assert.equal(classifyOutboundMemo('CONSOLIDATE:29050000'), 'CONSOLIDATE');
  assert.equal(classifyOutboundMemo('RAGNAROK:29050000'), 'RAGNAROK');
  assert.equal(classifyOutboundMemo('CUSTOM:123'), 'OTHER');
  assert.equal(classifyOutboundMemo(''), 'OTHER');
});

test('buildHaltsModel excludes config constants, distinguishes expired vs active NODEPAUSECHAINGLOBAL, and handles scheduled halts', () => {
  const currentHeight = 29_058_000;

  // Expired NODEPAUSECHAINGLOBAL + config constants + active/scheduled halts
  const expiredModel = buildHaltsModel(
    {
      PAUSEONSLASHTHRESHOLD: 50_000_000_000,
      NODEPAUSECHAINBLOCKS: 720,
      PAUSECHURNONSIGNINGHALT: 1,
      NODEPAUSECHAINGLOBAL: 29_055_392,
      HALTCHURNING: 1,
      HALTSIGNINGETH: 1,
      HALTETHTRADING: 29_050_000,
      HALTBTCTRADING: 29_059_000, // scheduled 1,000 blocks in future
      'PAUSELPDEPOSIT-ETH-DAI-0X6B175474E89094C44DA98B954EEDEAC495271D0F': 1,
      'HALTWASMCONTRACT-27DUYT': 1,
      'HALTWASMCS-J2HVNEPORBXW2R36GEMVNCUODKSI5L6FNMM7OJP2NUPEIWLEE4QA': 1,
      HALTDOGETRADING: 0
    },
    [],
    currentHeight,
    6
  );

  // Active = HALTCHURNING, HALTSIGNINGETH, HALTETHTRADING, PAUSELPDEPOSIT-ETH-DAI, HALTWASMCONTRACT, HALTWASMCS (6)
  // Scheduled = HALTBTCTRADING (1)
  // Excluded = PAUSEONSLASHTHRESHOLD, NODEPAUSECHAINBLOCKS, PAUSECHURNONSIGNINGHALT, HALTDOGETRADING(0), expired NODEPAUSECHAINGLOBAL
  assert.equal(expiredModel.activeCount, 6);
  assert.equal(expiredModel.scheduledCount, 1);
  assert.equal(expiredModel.nodePauseCountdowns.length, 0);
  assert.equal(expiredModel.expiredNodePauses.length, 1);
  assert.equal(expiredModel.expiredNodePauses[0].key, 'NODEPAUSECHAINGLOBAL');
  assert.equal(expiredModel.expiredNodePauses[0].expiredBlocksAgo, 2_608);

  assert.equal(expiredModel.scheduledCountdowns.length, 1);
  assert.equal(expiredModel.scheduledCountdowns[0].key, 'HALTBTCTRADING');
  assert.equal(expiredModel.scheduledCountdowns[0].remainingBlocks, 1_000);
  assert.equal(expiredModel.scheduledCountdowns[0].remainingSeconds, 6_000);

  assert.equal(expiredModel.groups.lpDeposits[0].label, 'ETH.DAI LP Deposit');
  assert.equal(expiredModel.groups.contracts.length, 2);
  assert.ok(expiredModel.signingHaltedChains.has('ETH'));
  assert.ok(expiredModel.tradingHaltedChains.has('ETH'));
  assert.ok(!expiredModel.tradingHaltedChains.has('BTC')); // future scheduled halt is not active yet

  // Active NODEPAUSECHAINGLOBAL countdown
  const activeNodePause = buildHaltsModel(
    { NODEPAUSECHAINGLOBAL: 29_058_500 },
    [],
    currentHeight,
    6
  );
  assert.equal(activeNodePause.activeCount, 1);
  assert.equal(activeNodePause.nodePauseCountdowns.length, 1);
  assert.equal(activeNodePause.nodePauseCountdowns[0].remainingBlocks, 500);
  assert.equal(activeNodePause.nodePauseCountdowns[0].remainingSeconds, 3_000);
  assert.ok(activeNodePause.signingHaltedChains.has('*'));
  assert.ok(activeNodePause.tradingHaltedChains.has('*'));
});

test('buildInFlightModel deduplicates market vs limit streaming swaps, handles null queues, tags signing halts, and ranks TSS blame', () => {
  const currentHeight = 29_058_000;

  const model = buildInFlightModel({
    currentHeight,
    secondsPerBlock: 6,
    pools: [
      { asset: 'BTC.BTC', asset_tor_price: '10000000000000' }, // $100k
      { asset: 'ETH.ETH', asset_tor_price: '300000000000' }, // $3k
      { asset: 'ETH.DAI-0X6B17', asset_tor_price: '100000000' }, // $1
      { asset: 'BSC.USDT-0X55D3', asset_tor_price: '100000000' } // $1
    ],
    network: { rune_price_in_tor: '50000000' }, // $0.50
    mimir: {
      HALTSIGNINGETH: 1,
      HALTETHTRADING: 1
    },
    inboundAddresses: [
      { chain: 'BTC', halted: false },
      { chain: 'ETH', halted: false, chain_trading_paused: true }
    ],
    streamingSwaps: [
      {
        tx_id: 'MARKET_ACTIVE_1',
        interval: 2,
        quantity: 10,
        count: 4,
        initial_height: 29_057_990,
        last_height: 29_057_998,
        source_asset: 'BTC.BTC',
        target_asset: 'THOR.RUNE',
        deposit: '100000000', // 1 BTC = $100,000
        in: '40000000',
        out: '8000000000000',
        failed_swaps: [],
        failed_swap_reasons: []
      },
      {
        tx_id: 'MARKET_HALTED_2',
        interval: 1,
        quantity: 3,
        count: 1,
        initial_height: 29_050_000,
        last_height: 29_050_001,
        source_asset: 'BTC~BTC',
        target_asset: 'ETH~ETH',
        deposit: '10000000', // 0.1 BTC = $10,000
        in: '3333333',
        out: '100000000',
        failed_swaps: [1],
        failed_swap_reasons: ['emit asset less than price limit']
      },
      {
        tx_id: 'LIMIT_STREAMING_1',
        interval: 1,
        quantity: 4,
        count: 12,
        initial_height: 29_050_000,
        last_height: 29_057_999,
        source_asset: 'BSC.USDT-0X55D3',
        target_asset: 'BTC.BTC',
        deposit: '500000000000', // $5,000
        in: '250000000000',
        out: '2500000'
      }
    ],
    queueSwaps: [
      { tx: { id: 'MARKET_ACTIVE_1' } },
      { tx: { id: 'MARKET_HALTED_2' } },
      { tx: { id: 'LIMIT_STREAMING_1' }, swap_type: 'limit' },
      { tx: { id: 'LIMIT_RESTING_2' }, swap_type: 'limit' }
    ],
    limitSummary: {
      total_limit_swaps: '2',
      total_value_usd: '700000000000', // $7,000
      asset_pairs: [
        {
          source_asset: 'BSC.USDT-0X55D3',
          target_asset: 'BTC.BTC',
          count: '2',
          total_value_usd: '700000000000'
        }
      ]
    },
    limitSwaps: {
      limit_swaps: [
        {
          swap: {
            tx: {
              id: 'LIMIT_STREAMING_1',
              coins: [{ asset: 'BSC.USDT-0X55D3', amount: '500000000000' }]
            },
            target_asset: 'BTC.BTC',
            trade_target: '5000000',
            state: { deposit: '500000000000', in: '250000000000', out: '2500000' }
          },
          ratio: '1000',
          blocks_since_created: '500',
          time_to_expiry_blocks: '42700'
        },
        {
          swap: {
            tx: {
              id: 'LIMIT_RESTING_2',
              coins: [{ asset: 'BSC.USDT-0X55D3', amount: '200000000000' }]
            },
            target_asset: 'BTC.BTC',
            trade_target: '2000000',
            state: { deposit: '200000000000', in: '0', out: '0' }
          },
          ratio: '1000',
          blocks_since_created: '1200',
          time_to_expiry_blocks: '42000'
        }
      ]
    },
    queueSummary: {
      swap: 4,
      outbound: 2,
      internal: 0,
      scheduled_outbound_value: '0',
      scheduled_outbound_clout: '0'
    },
    outboundQueue: [
      {
        height: 29_058_200,
        vault_pub_key: 'thorpub1xxxxzltm',
        in_hash: 'IN_ETH_1',
        chain: 'ETH',
        to_address: '0x123',
        coin: { asset: 'ETH.DAI-0X6B17', amount: '400000000000' }, // $4,000
        memo: 'REFUND:IN_ETH_1'
      },
      {
        height: 29_058_002,
        vault_pub_key: 'thorpub1xxxx3mfu',
        in_hash: 'IN_BTC_1',
        chain: 'BTC',
        to_address: 'bc1qabc',
        coin: { asset: 'BTC.BTC', amount: '5000000' }, // 0.05 BTC = $5,000
        memo: 'OUT:IN_BTC_1'
      }
    ],
    scheduledOutbounds: null, // explicitly verify null handling!
    blameNodes: [
      {
        node_address: 'thor1aaaa0000node1',
        node_operator_address: 'thor1op0000op1',
        keygen_blame_count_total: 0,
        keysign_blame_count_total: 2,
        keygen_blame_count_since_churn: 0,
        keysign_blame_count_since_churn: 0
      },
      {
        node_address: 'thor1bbbb0000node2',
        node_operator_address: 'thor1op0000op2',
        keygen_blame_count_total: 1,
        keysign_blame_count_total: 9,
        keygen_blame_count_since_churn: 1,
        keysign_blame_count_since_churn: 4
      }
    ]
  });

  // 1A: Market streaming excludes LIMIT_STREAMING_1
  assert.equal(model.marketStreaming.count, 2);
  assert.equal(model.marketStreaming.activeCount, 1);
  assert.equal(model.marketStreaming.activeDepositUsd, 100_000);
  assert.equal(model.marketStreaming.pausedCount, 1);
  assert.equal(model.marketStreaming.pausedDepositUsd, 10_000);
  assert.equal(model.marketStreaming.totalDepositUsd, 110_000);
  assert.equal(model.marketStreaming.failingCount, 1);

  const activeSwap = model.marketStreaming.rows.find((r) => r.txId === 'MARKET_ACTIVE_1');
  assert.equal(activeSwap.progressPct, 40);
  assert.equal(activeSwap.isPaused, false);
  assert.equal(activeSwap.etaBlocks, 12); // (10 - 4) * 2
  assert.equal(activeSwap.etaSeconds, 72);

  const haltedSwap = model.marketStreaming.rows.find((r) => r.txId === 'MARKET_HALTED_2');
  assert.equal(haltedSwap.tradingHalted, true);
  assert.equal(haltedSwap.isPaused, true);
  assert.equal(haltedSwap.etaBlocks, null);
  assert.equal(haltedSwap.failedCount, 1);
  assert.equal(haltedSwap.failedPct, 100);

  // 1B: Standing limit swaps includes both, priced from remaining unswapped deposit ($2,500 + $2,000 = $4,500)
  // rather than THORNode's buggy limit_swaps/summary USD field
  assert.equal(model.limitSwaps.totalCount, 2);
  assert.equal(model.limitSwaps.streamingCount, 1);
  assert.equal(model.limitSwaps.totalValueUsd, 4_500);
  assert.equal(model.limitSwaps.activeCount, 2);
  assert.equal(model.limitSwaps.activeValueUsd, 4_500);
  assert.equal(model.limitSwaps.haltedCount, 0);
  assert.equal(model.limitSwaps.haltedValueUsd, 0);
  assert.equal(model.limitSwaps.rows[0].txId, 'LIMIT_STREAMING_1');
  assert.equal(model.limitSwaps.rows[0].isStreaming, true);
  assert.equal(model.limitSwaps.rows[0].filledPct, 50);
  assert.equal(model.limitSwaps.rows[1].txId, 'LIMIT_RESTING_2');
  assert.equal(model.limitSwaps.rows[1].isStreaming, false);

  // 2A: Null scheduledOutbounds handled gracefully
  assert.equal(model.scheduledOutbounds.count, 0);
  assert.deepEqual(model.scheduledOutbounds.rows, []);

  // 2B: Immediate outbound queue tags ETH signing halt & BTC scheduled retry without negative age
  assert.equal(model.outboundQueue.count, 2);
  assert.equal(model.outboundQueue.signingPausedCount, 1);
  assert.equal(model.outboundQueue.totalUsd, 9_000);
  const ethGroup = model.outboundQueue.byChain.find((g) => g.chain === 'ETH');
  assert.equal(ethGroup.signingHalted, true);
  assert.equal(ethGroup.items[0].status, 'signing_paused');
  assert.equal(ethGroup.items[0].memoType, 'REFUND');
  assert.equal(ethGroup.items[0].vaultShort, '.zltm');
  const btcGroup = model.outboundQueue.byChain.find((g) => g.chain === 'BTC');
  assert.equal(btcGroup.signingHalted, false);
  assert.equal(btcGroup.items[0].status, 'scheduled_retry');
  assert.equal(btcGroup.items[0].blocksDelta, 2);

  // 2C: TSS blame
  assert.equal(model.tssBlame.totalNodes, 2);
  assert.equal(model.tssBlame.nodesWithAnySinceChurn, 1);
  assert.equal(model.tssBlame.totalKeysignSinceChurn, 4);
  assert.equal(model.tssBlame.totalKeygenSinceChurn, 1);
  assert.equal(model.tssBlame.sinceChurnRows[0].nodeShort, '.ode2');
  assert.equal(model.tssBlame.allTimeRows.length, 2);
});

test('buildInFlightModel combines scheduled and immediate outbounds by asset with totals and status counts', () => {
  const model = buildInFlightModel({
    currentHeight: 29_058_000,
    secondsPerBlock: 6,
    pools: [
      { asset: 'BTC.BTC', asset_tor_price: '10000000000000' }, // $100k
      { asset: 'ETH.DAI-0X6B17', asset_tor_price: '100000000' } // $1
    ],
    mimir: { HALTSIGNINGETH: 1 },
    scheduledOutbounds: [
      {
        height: 29_058_050,
        vault_pub_key: 'thorpub1xxxxfugl',
        in_hash: 'SCHED_BTC_1',
        chain: 'BTC',
        to_address: 'bc1qsched',
        coin: { asset: 'BTC.BTC', amount: '50000000' }, // 0.5 BTC = $50k
        memo: 'OUT:SCHED_BTC_1'
      }
    ],
    outboundQueue: [
      {
        height: 29_058_001,
        vault_pub_key: 'thorpub1xxxx3mfu',
        in_hash: 'IMM_BTC_1',
        chain: 'BTC',
        to_address: 'bc1qimm',
        coin: { asset: 'BTC.BTC', amount: '10000000' }, // 0.1 BTC = $10k
        memo: 'OUT:IMM_BTC_1'
      },
      {
        height: 29_057_600,
        vault_pub_key: 'thorpub1xxxxzltm',
        in_hash: 'IMM_DAI_1',
        chain: 'ETH',
        to_address: '0xabc',
        coin: { asset: 'ETH.DAI-0X6B17', amount: '400000000000' }, // $4k
        memo: 'REFUND:IMM_DAI_1'
      }
    ]
  });

  assert.equal(model.outboundByAsset.length, 2);
  // BTC ($60k total) sorts ahead of ETH.DAI ($4k total)
  const btcGroup = model.outboundByAsset[0];
  assert.equal(btcGroup.asset.label, 'BTC');
  assert.equal(btcGroup.scheduledCount, 1);
  assert.equal(btcGroup.immediateCount, 1);
  assert.equal(btcGroup.totalCount, 2);
  assert.equal(Math.round(btcGroup.totalAmount * 100) / 100, 0.6);
  assert.equal(btcGroup.totalUsd, 60_000);
  assert.equal(btcGroup.signingHalted, false);
  assert.equal(btcGroup.soonestScheduledEtaSeconds, 300); // 50 blocks * 6s
  assert.equal(btcGroup.items[0].queueKind, 'scheduled');
  assert.equal(btcGroup.items[1].queueKind, 'immediate');

  const daiGroup = model.outboundByAsset[1];
  assert.equal(daiGroup.asset.label, 'ETH.DAI');
  assert.equal(daiGroup.scheduledCount, 0);
  assert.equal(daiGroup.immediateCount, 1);
  assert.equal(daiGroup.signingHalted, true);
});

test('buildInFlightModel sorts unhalted streaming and limit swaps ahead of larger halted swaps', () => {
  const currentHeight = 29_058_000;
  const model = buildInFlightModel({
    currentHeight,
    secondsPerBlock: 6,
    pools: [
      { asset: 'BTC.BTC', asset_tor_price: '10000000000000' }, // $100k
      { asset: 'ETH.ETH', asset_tor_price: '300000000000' }, // $3k
      { asset: 'SOL.SOL', asset_tor_price: '10000000000' } // $100
    ],
    network: { rune_price_in_tor: '50000000' },
    mimir: { HALTETHTRADING: 1 },
    streamingSwaps: [
      {
        tx_id: 'HALTED_WHALE',
        interval: 1,
        quantity: 10,
        count: 2,
        initial_height: 29_050_000,
        last_height: 29_050_002,
        source_asset: 'ETH.ETH',
        target_asset: 'BTC.BTC',
        deposit: '10000000000', // 100 ETH = $300k (halted)
        in: '2000000000',
        out: '60000000'
      },
      {
        tx_id: 'UNHALTED_SMALL',
        interval: 1,
        quantity: 5,
        count: 1,
        initial_height: 29_057_998,
        last_height: 29_057_999,
        source_asset: 'SOL.SOL',
        target_asset: 'THOR.RUNE',
        deposit: '500000000', // 5 SOL = $500 (unhalted)
        in: '100000000',
        out: '20000000000'
      }
    ],
    queueSwaps: [
      { tx: { id: 'HALTED_WHALE' } },
      { tx: { id: 'UNHALTED_SMALL' } },
      { tx: { id: 'LIMIT_HALTED_BIG' }, swap_type: 'limit' },
      { tx: { id: 'LIMIT_UNHALTED_SMALL' }, swap_type: 'limit' }
    ],
    limitSwaps: {
      limit_swaps: [
        {
          swap: {
            tx: {
              id: 'LIMIT_HALTED_BIG',
              coins: [{ asset: 'ETH.ETH', amount: '10000000000' }] // $300k, halted
            },
            target_asset: 'BTC.BTC',
            trade_target: '300000000',
            state: { deposit: '10000000000', in: '0', out: '0' }
          },
          blocks_since_created: '100',
          time_to_expiry_blocks: '43100'
        },
        {
          swap: {
            tx: {
              id: 'LIMIT_UNHALTED_SMALL',
              coins: [{ asset: 'SOL.SOL', amount: '100000000' }] // $100, unhalted
            },
            target_asset: 'THOR.RUNE',
            trade_target: '20000000000',
            state: { deposit: '100000000', in: '0', out: '0' }
          },
          blocks_since_created: '500',
          time_to_expiry_blocks: '42700'
        }
      ]
    }
  });

  assert.equal(model.marketStreaming.rows[0].txId, 'UNHALTED_SMALL');
  assert.equal(model.marketStreaming.rows[1].txId, 'HALTED_WHALE');
  assert.equal(model.limitSwaps.rows[0].txId, 'LIMIT_UNHALTED_SMALL');
  assert.equal(model.limitSwaps.rows[1].txId, 'LIMIT_HALTED_BIG');
});

test('buildInFlightModel detects rapid swaps (omitted or 0 interval) and computes rapid ETA bounds from Mimir', () => {
  const currentHeight = 29_058_000;
  const pools = [{ asset: 'SOL.SOL', asset_tor_price: '10000000000' }];

  const rapidEnabled = buildInFlightModel({
    currentHeight,
    secondsPerBlock: 6,
    pools,
    mimir: {
      ENABLEADVSWAPQUEUE: 1,
      ADVSWAPQUEUERAPIDSWAPMAX: 3
    },
    streamingSwaps: [
      {
        // interval omitted (proto3 json omitempty for 0)
        tx_id: 'RAPID_OMITTED',
        quantity: 44,
        count: 14,
        initial_height: 29_057_990,
        last_height: 29_057_999,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '30000000000'
      },
      {
        tx_id: 'STANDARD_1BLK',
        interval: 1,
        quantity: 44,
        count: 14,
        initial_height: 29_057_990,
        last_height: 29_057_999,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '10000000000'
      }
    ]
  });

  assert.equal(rapidEnabled.marketStreaming.rapidCount, 1);
  assert.equal(rapidEnabled.marketStreaming.rapidSwapMax, 3);

  const rapidRow = rapidEnabled.marketStreaming.rows.find((r) => r.txId === 'RAPID_OMITTED');
  assert.equal(rapidRow.isRapid, true);
  assert.equal(rapidRow.interval, 0);
  assert.equal(rapidRow.rapidMaxPerBlock, 3);
  assert.equal(rapidRow.etaMinBlocks, 10); // ceil(30 / 3)
  assert.equal(rapidRow.etaMaxBlocks, 30);
  assert.equal(rapidRow.etaMinSeconds, 60);
  assert.equal(rapidRow.etaMaxSeconds, 180);

  const standardRow = rapidEnabled.marketStreaming.rows.find((r) => r.txId === 'STANDARD_1BLK');
  assert.equal(standardRow.isRapid, false);
  assert.equal(standardRow.interval, 1);
  assert.equal(standardRow.rapidMaxPerBlock, 1);
  assert.equal(standardRow.etaMinBlocks, 30);
  assert.equal(standardRow.etaMaxBlocks, 30);

  // When adv swap queue is disabled, rapidMaxPerBlock falls back to 1
  const rapidDisabled = buildInFlightModel({
    currentHeight,
    secondsPerBlock: 6,
    pools,
    mimir: { ENABLEADVSWAPQUEUE: 0, ADVSWAPQUEUERAPIDSWAPMAX: 3 },
    streamingSwaps: [
      {
        tx_id: 'RAPID_ZERO',
        interval: 0,
        quantity: 44,
        count: 14,
        initial_height: 29_057_990,
        last_height: 29_057_999,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '30000000000'
      }
    ]
  });
  assert.equal(rapidDisabled.marketStreaming.rows[0].isRapid, true);
  assert.equal(rapidDisabled.marketStreaming.rows[0].rapidMaxPerBlock, 1);
  assert.equal(rapidDisabled.marketStreaming.rows[0].etaMinBlocks, 30);
  assert.equal(rapidDisabled.marketStreaming.rows[0].etaMaxBlocks, 30);
});

test('buildInFlightModel builds trade asset balances sorted lowest USD to highest and filters dead zero entries', () => {
  const model = buildInFlightModel({
    currentHeight: 29_058_000,
    pools: [
      { asset: 'BTC.BTC', status: 'Available', asset_tor_price: '10000000000000', balance_asset: '10000000000' }, // $100k, 100 BTC depth
      { asset: 'BASE.ETH', status: 'Available', asset_tor_price: '300000000000', balance_asset: '1000000000' }, // $3k, 10 ETH depth
      { asset: 'ETH.XRUNE-0X69FA', status: 'Available', asset_tor_price: '1000000', balance_asset: '100000000000' }, // $0.01, zero trade units
      { asset: 'THOR.TCY', status: 'Available', asset_tor_price: '10000000', balance_asset: '100000000000' }, // native THOR excluded
      { asset: 'ETH.LINK-0X5149', status: 'Staged', asset_tor_price: '1000000000', balance_asset: '10000000000' } // $10, staged
    ],
    tradeUnits: [
      { asset: 'BTC~BTC', depth: '500000000', units: '500000000' }, // 5 BTC = $500k
      { asset: 'BASE~ETH', depth: '10000000', units: '10000000' }, // 0.1 ETH = $300
      { asset: 'ETH~LINK-0X5149', depth: '500000000', units: '500000000' }, // 5 LINK = $50 (Staged)
      { asset: 'ETH~AAAA', depth: '0', units: '0' } // dead zero entry without pool -> excluded
    ]
  });

  assert.equal(model.tradeAssets.totalCount, 4);
  assert.equal(model.tradeAssets.availableCount, 3);
  assert.equal(model.tradeAssets.totalUsd, 500_350);
  assert.equal(model.tradeAssets.availableTotalUsd, 500_300);

  // Sorted lowest USD -> highest USD: ETH.XRUNE ($0) -> ETH.LINK ($50) -> BASE.ETH ($300) -> BTC ($500k)
  assert.deepEqual(
    model.tradeAssets.rows.map((r) => r.asset.label),
    ['ETH.XRUNE', 'ETH.LINK', 'BASE.ETH', 'BTC']
  );
  assert.equal(model.tradeAssets.rows[2].pctOfPool, 1); // 0.1 / 10 = 1%
  assert.equal(model.tradeAssets.rows[3].pctOfPool, 5); // 5 / 100 = 5%
});

test('buildInFlightModel attaches realized TC fees for successful subswaps only and never fabricates missing ledger rows', () => {
  const model = buildInFlightModel({
    currentHeight: 29_060_900,
    network: { rune_price_in_tor: '50000000' }, // $0.50 per RUNE
    pools: [
      { asset: 'SOL.SOL', status: 'Available', asset_tor_price: '6000000000' }, // $60
      { asset: 'BTC.BTC', status: 'Available', asset_tor_price: '5000000000000' } // $50,000
    ],
    swapFeeRuneE8ByTx: {
      '5ABDSP1234WOD4': '20000000000' // 200 RUNE = $100.00
    },
    streamingSwaps: [
      {
        tx_id: '5aBDSP1234wod4', // mixed-case Solana tx hash
        interval: 1,
        quantity: 186,
        count: 175,
        initial_height: 29_060_700,
        last_height: 29_060_899,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '50000000000',
        in: '47000000000',
        out: '56967000',
        failed_swaps: [1, 2, 3]
      },
      {
        tx_id: 'ALL_FAILED_TX',
        interval: 1,
        quantity: 10,
        count: 4,
        initial_height: 29_060_890,
        last_height: 29_060_899,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '1000000000',
        in: '0',
        out: '0',
        failed_swaps: [1, 2, 3, 4]
      },
      {
        tx_id: 'UNINDEXED_IN_PROGRESS',
        interval: 1,
        quantity: 10,
        count: 2,
        initial_height: 29_060_898,
        last_height: 29_060_899,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '1000000000',
        in: '200000000',
        out: '200000',
        failed_swaps: []
      }
    ]
  });

  const solSwap = model.marketStreaming.rows.find((r) => r.txId === '5aBDSP1234wod4');
  assert.equal(solSwap.successfulSubSwaps, 172);
  assert.equal(solSwap.tcFeeRune, 200);
  assert.equal(solSwap.tcFeeUsd, 100);

  const failedSwap = model.marketStreaming.rows.find((r) => r.txId === 'ALL_FAILED_TX');
  assert.equal(failedSwap.successfulSubSwaps, 0);
  assert.equal(failedSwap.tcFeeRune, 0);
  assert.equal(failedSwap.tcFeeUsd, 0);

  const unindexed = model.marketStreaming.rows.find((r) => r.txId === 'UNINDEXED_IN_PROGRESS');
  assert.equal(unindexed.successfulSubSwaps, 2);
  assert.equal(unindexed.tcFeeRune, null);
  assert.equal(unindexed.tcFeeUsd, null);
});

test('buildInFlightModel renders 1-block completed streaming swaps ahead of halted swaps without inflating active totals', () => {
  const model = buildInFlightModel({
    currentHeight: 29_080_101,
    mimir: { ENABLEADVSWAPQUEUE: 1, ADVSWAPQUEUERAPIDSWAPMAX: 3, HALTETHTRADING: 1 },
    network: { rune_price_in_tor: '50000000' }, // $0.50
    pools: [
      { asset: 'BTC.BTC', status: 'Available', asset_tor_price: '5000000000000' }, // $50,000
      { asset: 'SOL.SOL', status: 'Available', asset_tor_price: '6000000000' }, // $60
      { asset: 'ETH.ETH', status: 'Available', asset_tor_price: '150000000000' } // $1,500
    ],
    swapFeeRuneE8ByTx: {
      DONE_3_OF_3: '200000000' // 2 RUNE = $1.00
    },
    streamingSwaps: [
      {
        tx_id: 'HALTED_ETH_SWAP',
        interval: 10,
        quantity: 309,
        count: 280,
        initial_height: 29_070_000,
        last_height: 29_079_000,
        source_asset: 'ETH.ETH',
        target_asset: 'BTC.BTC',
        deposit: '10000000000', // 100 ETH ($150k)
        in: '9000000000',
        out: '270000000'
      },
      {
        tx_id: 'ACTIVE_SOL_SWAP',
        interval: 0,
        quantity: 10,
        count: 4,
        initial_height: 29_080_099,
        last_height: 29_080_101,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '10000000000', // 100 SOL ($6,000)
        in: '4000000000',
        out: '4800000'
      }
    ],
    completedStreamingSwaps: [
      {
        tx_id: 'DONE_3_OF_3',
        interval: 0,
        quantity: 3,
        count: 3,
        initial_height: 29_080_100,
        last_height: 29_080_101,
        completed_height: 29_080_101,
        source_asset: 'BTC~BTC',
        target_asset: 'SOL~SOL',
        deposit: '1000000', // 0.01 BTC ($500)
        in: '1000000',
        out: '830000000',
        failed_swaps: [],
        failed_swap_reasons: []
      },
      {
        tx_id: 'REFUNDED_3_OF_3',
        interval: 0,
        quantity: 3,
        count: 3,
        last_height: 29_080_101,
        completed_height: 29_080_101,
        source_asset: 'SOL~SOL',
        target_asset: 'BTC~BTC',
        deposit: '500000000', // 5 SOL ($300)
        in: '0',
        out: '0',
        failed_swaps: [1, 2, 3],
        failed_swap_reasons: ['slip limit', 'slip limit', 'slip limit']
      }
    ]
  });

  // Live in-flight totals exclude completed cards; succeeded vs refunded are tracked separately.
  assert.equal(model.marketStreaming.count, 2);
  assert.equal(model.marketStreaming.activeCount, 1);
  assert.equal(model.marketStreaming.haltedCount, 1);
  assert.equal(model.marketStreaming.stalledCount, 0);
  assert.equal(model.marketStreaming.pausedCount, 1);
  assert.equal(model.marketStreaming.completedCount, 2);
  assert.equal(model.marketStreaming.succeededCompletedCount, 1);
  assert.equal(model.marketStreaming.refundedCount, 1);
  assert.equal(model.marketStreaming.rows.length, 4);

  // Ordering: active -> completed -> refunded -> stalled -> halted.
  assert.deepEqual(
    model.marketStreaming.rows.map((r) => r.txId),
    ['ACTIVE_SOL_SWAP', 'DONE_3_OF_3', 'REFUNDED_3_OF_3', 'HALTED_ETH_SWAP']
  );

  const done = model.marketStreaming.rows.find((r) => r.txId === 'DONE_3_OF_3');
  assert.equal(done.isCompleted, true);
  assert.equal(done.isRefunded, false);
  assert.equal(done.progressPct, 100);
  assert.equal(done.count, 3);
  assert.equal(done.quantity, 3);
  assert.equal(done.remainingSubSwaps, 0);
  assert.equal(done.etaSeconds, null);
  assert.equal(done.tcFeeRune, 2);
  assert.equal(done.tcFeeUsd, 1);
  assert.equal(done.completedHeight, 29_080_101);

  const refunded = model.marketStreaming.rows.find((r) => r.txId === 'REFUNDED_3_OF_3');
  assert.equal(refunded.isCompleted, true);
  assert.equal(refunded.isRefunded, true);
  assert.equal(refunded.progressPct, 100);
  assert.equal(refunded.failedPct, 100);
  assert.equal(refunded.tcFeeUsd, 0);
});

test('buildInFlightModel ranks active > done > refunded > stalled > halted, separates halted vs paused counts, and drops stale completions', () => {
  const model = buildInFlightModel({
    currentHeight: 29_084_529, // simulates lagging status-live height while open swap is already at 29_084_531
    mimir: { ENABLEADVSWAPQUEUE: 1, ADVSWAPQUEUERAPIDSWAPMAX: 3, HALTETHTRADING: 1 },
    network: { rune_price_in_tor: '50000000' },
    pools: [
      { asset: 'BTC.BTC', status: 'Available', asset_tor_price: '5000000000000' }, // $50,000
      { asset: 'SOL.SOL', status: 'Available', asset_tor_price: '10000000000' }, // $100
      { asset: 'ETH.ETH', status: 'Available', asset_tor_price: '200000000000' } // $2,000
    ],
    streamingSwaps: [
      {
        tx_id: 'ACTIVE_SMALL',
        interval: 0,
        quantity: 3,
        count: 1,
        initial_height: 29_084_531,
        last_height: 29_084_531,
        source_asset: 'SOL~SOL',
        target_asset: 'BTC~BTC',
        deposit: '1000000000', // $1,000 (smallest active)
        in: '0',
        out: '0'
      },
      {
        tx_id: 'STALLED_UNHALTED',
        interval: 1,
        quantity: 10,
        count: 2,
        initial_height: 29_084_400,
        last_height: 29_084_450, // stalled >10 blocks on unhalted pair
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '5000000000', // $5,000
        in: '1000000000',
        out: '2000000'
      },
      {
        tx_id: 'HALTED_WHALE',
        interval: 10,
        quantity: 100,
        count: 20,
        initial_height: 29_080_000,
        last_height: 29_080_200,
        source_asset: 'ETH.ETH',
        target_asset: 'BTC.BTC',
        deposit: '10000000000', // $200,000
        in: '2000000000',
        out: '80000000'
      }
    ],
    completedStreamingSwaps: [
      {
        tx_id: 'BIG_REFUNDED_CURRENT',
        interval: 0,
        quantity: 4,
        count: 4,
        last_height: 29_084_531,
        completed_height: 29_084_531,
        source_asset: 'BTC~BTC',
        target_asset: 'SOL~SOL',
        deposit: '50000000', // $25,000 (larger than active & done)
        in: '0',
        out: '0',
        failed_swaps: [1, 2, 3, 4]
      },
      {
        tx_id: 'MEDIUM_DONE_CURRENT',
        interval: 0,
        quantity: 3,
        count: 3,
        initial_height: 29_084_530,
        last_height: 29_084_531,
        completed_height: 29_084_531,
        source_asset: 'BTC~BTC',
        target_asset: 'SOL~SOL',
        deposit: '20000000', // $10,000 (larger than active)
        in: '20000000',
        out: '10000000000',
        failed_swaps: []
      },
      {
        tx_id: 'ONE_BLOCK_RAPID_EXCLUDED',
        interval: 0,
        quantity: 3,
        count: 3,
        initial_height: 29_084_531,
        last_height: 29_084_531,
        completed_height: 29_084_531,
        source_asset: 'BTC~BTC',
        target_asset: 'SOL~SOL',
        deposit: '80000000', // $40,000 single-block rapid swap -> must drop
        in: '80000000',
        out: '40000000000',
        failed_swaps: []
      },
      {
        tx_id: 'STALE_REFUNDED_529',
        interval: 0,
        quantity: 3,
        count: 3,
        last_height: 29_084_529,
        completed_height: 29_084_529, // older than ACTIVE_SMALL's initial_height 29_084_531 -> must drop
        source_asset: 'BTC~BTC',
        target_asset: 'SOL~SOL',
        deposit: '100000000',
        in: '0',
        out: '0',
        failed_swaps: [1, 2, 3]
      }
    ]
  });

  // Strict rank order despite larger USD on refunded/completed/halted rows, and stale #29,084,529 dropped.
  assert.deepEqual(
    model.marketStreaming.rows.map((r) => r.txId),
    ['ACTIVE_SMALL', 'MEDIUM_DONE_CURRENT', 'BIG_REFUNDED_CURRENT', 'STALLED_UNHALTED', 'HALTED_WHALE']
  );

  // Separate halted vs stalled/paused counts and USD, plus separate succeeded vs refunded completion counts.
  assert.equal(model.marketStreaming.count, 3);
  assert.equal(model.marketStreaming.activeCount, 1);
  assert.equal(model.marketStreaming.activeDepositUsd, 1_000);
  assert.equal(model.marketStreaming.stalledCount, 1);
  assert.equal(model.marketStreaming.stalledDepositUsd, 5_000);
  assert.equal(model.marketStreaming.haltedCount, 1);
  assert.equal(model.marketStreaming.haltedDepositUsd, 200_000);
  assert.equal(model.marketStreaming.pausedCount, 2);
  assert.equal(model.marketStreaming.pausedDepositUsd, 205_000);
  assert.equal(model.marketStreaming.completedCount, 2);
  assert.equal(model.marketStreaming.succeededCompletedCount, 1);
  assert.equal(model.marketStreaming.refundedCount, 1);
});

test('advanceCompletedStreamingFallbackState carries over disappeared swaps for 1 block and defers to backend array when present', () => {
  const block100 = {
    streamingSwaps: [
      { tx_id: 'SWAP_A', quantity: 3, count: 2, source_asset: 'BTC~BTC', target_asset: 'SOL~SOL', deposit: '1000', in: '666', out: '500' }
    ],
    limitSwaps: { limit_swaps: [] }
  };
  let state = { height: 0, raw: null, completedStreamingSwaps: [] };
  state = advanceCompletedStreamingFallbackState(state, block100, 100);
  assert.equal(state.completedStreamingSwaps.length, 0);

  // Block 101: SWAP_A vanishes -> held for 1 block as 3/3 completed.
  const block101 = { streamingSwaps: [], limitSwaps: { limit_swaps: [] } };
  state = advanceCompletedStreamingFallbackState(state, block101, 101);
  assert.equal(state.completedStreamingSwaps.length, 1);
  assert.equal(state.completedStreamingSwaps[0].tx_id, 'SWAP_A');
  assert.equal(state.completedStreamingSwaps[0].count, 3);
  assert.equal(state.completedStreamingSwaps[0].completed_height, 101);

  // Same rawData reference on height tick keeps state intact until next payload arrives.
  const sameRef = advanceCompletedStreamingFallbackState(state, block101, 102);
  assert.equal(sameRef.completedStreamingSwaps.length, 1);

  // Block 102 payload arrives -> clears SWAP_A after exactly 1 block.
  const block102 = { streamingSwaps: [], limitSwaps: { limit_swaps: [] } };
  state = advanceCompletedStreamingFallbackState(state, block102, 102);
  assert.equal(state.completedStreamingSwaps.length, 0);

  // Authoritative backend completedStreamingSwaps array always wins directly.
  const backendPayload = {
    streamingSwaps: [],
    completedStreamingSwaps: [{ tx_id: 'BACKEND_DONE', quantity: 3, count: 3, completed_height: 103 }]
  };
  state = advanceCompletedStreamingFallbackState(state, backendPayload, 103);
  assert.deepEqual(state.completedStreamingSwaps, backendPayload.completedStreamingSwaps);
});

test('buildInFlightModel evaluates swap stall and outbound delay against snapshotHeight rather than a newer live WebSocket height', () => {
  const model = buildInFlightModel({
    currentHeight: 29_087_196, // live WebSocket head (+387 blocks ahead of stale REST snapshot)
    snapshotHeight: 29_086_809, // block at which the in-flight snapshot was captured
    mimir: { ENABLEADVSWAPQUEUE: 1, ADVSWAPQUEUERAPIDSWAPMAX: 3 },
    network: { rune_price_in_tor: '50000000' },
    pools: [
      { asset: 'BTC.BTC', status: 'Available', asset_tor_price: '5000000000000' },
      { asset: 'SOL.SOL', status: 'Available', asset_tor_price: '6000000000' }
    ],
    streamingSwaps: [
      {
        tx_id: 'NORMAL_SWAP_IN_STALE_SNAPSHOT',
        interval: 1,
        quantity: 20,
        count: 5,
        initial_height: 29_086_804,
        last_height: 29_086_809,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '1000000000',
        in: '250000000',
        out: '300000'
      },
      {
        tx_id: 'TRULY_STALLED_IN_SNAPSHOT',
        interval: 1,
        quantity: 20,
        count: 5,
        initial_height: 29_086_750,
        last_height: 29_086_770,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '1000000000',
        in: '250000000',
        out: '300000'
      }
    ],
    outboundQueue: [
      {
        in_hash: 'NORMAL_OUTBOUND',
        chain: 'BTC',
        coin: { asset: 'BTC.BTC', amount: '1000000' },
        height: 29_086_805,
        memo: 'OUT:NORMAL_OUTBOUND'
      }
    ]
  });

  const normalSwap = model.marketStreaming.rows.find((r) => r.txId === 'NORMAL_SWAP_IN_STALE_SNAPSHOT');
  assert.equal(normalSwap.stalledBlocks, 0);
  assert.equal(normalSwap.isPaused, false);

  const stalledSwap = model.marketStreaming.rows.find((r) => r.txId === 'TRULY_STALLED_IN_SNAPSHOT');
  assert.equal(stalledSwap.stalledBlocks, 38);
  assert.equal(stalledSwap.isPaused, true);

  const normalOutbound = model.outboundQueue.rows.find((r) => r.inHash === 'NORMAL_OUTBOUND');
  assert.equal(normalOutbound.status, 'signing');
  assert.equal(normalOutbound.blocksDelta, 0);
});

test('buildInFlightModel resolves affiliate logos/names for streaming, completed, and limit swaps', () => {
  const model = buildInFlightModel({
    currentHeight: 29_098_500,
    network: { rune_price_in_tor: '50000000' },
    pools: [
      { asset: 'SOL.SOL', status: 'Available', asset_tor_price: '6000000000' },
      { asset: 'ETH.ETH', status: 'Available', asset_tor_price: '200000000000' },
      { asset: 'BTC.BTC', status: 'Available', asset_tor_price: '5000000000000' }
    ],
    swapAffiliateByTx: {
      'F2EHKSCOMPOSITE1': '-_/t1',
      '450D3537UNKNOWN': 'mcp',
      'DONE_WITH_AFF': 'sto'
    },
    streamingSwaps: [
      {
        tx_id: 'F2EhKsComposite1', // mixed-case Solana hash
        interval: 1,
        quantity: 10,
        count: 4,
        initial_height: 29_098_495,
        last_height: 29_098_500,
        source_asset: 'SOL.SOL',
        target_asset: 'ETH.ETH',
        deposit: '10000000000',
        in: '4000000000',
        out: '100000000'
      },
      {
        tx_id: '450d3537unknown',
        interval: 1,
        quantity: 10,
        count: 3,
        initial_height: 29_098_495,
        last_height: 29_098_500,
        source_asset: 'BTC.BTC',
        target_asset: 'ETH.ETH',
        deposit: '10000000',
        in: '3000000',
        out: '75000000'
      },
      {
        tx_id: 'DIRECT_NO_AFF',
        interval: 1,
        quantity: 5,
        count: 1,
        initial_height: 29_098_499,
        last_height: 29_098_500,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '500000000',
        in: '100000000',
        out: '120000'
      }
    ],
    completedStreamingSwaps: [
      {
        tx_id: 'DONE_WITH_AFF',
        interval: 0,
        quantity: 3,
        count: 3,
        initial_height: 29_098_499,
        last_height: 29_098_500,
        completed_height: 29_098_500,
        source_asset: 'SOL.SOL',
        target_asset: 'BTC.BTC',
        deposit: '1000000000',
        in: '1000000000',
        out: '1200000'
      }
    ],
    limitSwaps: {
      limit_swaps: [
        {
          blocks_since_created: 10,
          time_to_expiry_blocks: 1000,
          ratio: '1.0',
          swap: {
            tx: {
              id: 'LIMIT_MEMO_AFF',
              coins: [{ asset: 'ETH.ETH', amount: '100000000' }],
              memo: '=<:BTC.BTC:bc1qdest:4000000:v0:15'
            },
            target_asset: 'BTC.BTC',
            trade_target: '4000000',
            state: { deposit: '100000000', in: '0', out: '0' }
          }
        }
      ]
    }
  });

  const composite = model.marketStreaming.rows.find((r) => r.txId === 'F2EhKsComposite1');
  assert.equal(composite.affiliateRoute, '-_/t1');
  assert.deepEqual(
    composite.affiliates.map((a) => ({ brandId: a.brandId, name: a.name, hasLogo: Boolean(a.logo) })),
    [
      { brandId: 'swapkit', name: 'SwapKit', hasLogo: true },
      { brandId: 'trust-wallet', name: 'Trust Wallet', hasLogo: true }
    ]
  );

  const unknown = model.marketStreaming.rows.find((r) => r.txId === '450d3537unknown');
  assert.equal(unknown.affiliateRoute, 'mcp');
  assert.equal(unknown.affiliates.length, 1);
  assert.equal(unknown.affiliates[0].known, false);
  assert.equal(unknown.affiliates[0].name, 'mcp');
  assert.equal(unknown.affiliates[0].logo, '');

  const direct = model.marketStreaming.rows.find((r) => r.txId === 'DIRECT_NO_AFF');
  assert.equal(direct.affiliateRoute, '');
  assert.deepEqual(direct.affiliates, []);

  const done = model.marketStreaming.rows.find((r) => r.txId === 'DONE_WITH_AFF');
  assert.equal(done.affiliates[0].brandId, 'thorchain-org');
  assert.equal(done.affiliates[0].name, 'swap.THORChain.org');

  const limit = model.limitSwaps.rows.find((r) => r.txId === 'LIMIT_MEMO_AFF');
  assert.equal(limit.affiliateRoute, 'v0');
  assert.equal(limit.affiliates[0].brandId, 'vultisig');
  assert.equal(limit.affiliates[0].name, 'Vultisig');

  // Tooltip displays all affiliate codes across mixed brands, same-brand aliases, and raw thor1 addresses
  const stoX3 = resolveInFlightAffiliates('sto/x3');
  const stoX3Tip = buildInFlightAffiliateTooltip(stoX3, 'sto/x3');
  assert.deepEqual(stoX3Tip.codes, ['sto', 'x3']);
  assert.equal(stoX3Tip.route, 'sto / x3');
  assert.equal(stoX3Tip.text, 'Affiliate codes: sto / x3 — swap.THORChain.org (sto) + x3');

  const sameBrand = resolveInFlightAffiliates('t1/ti');
  assert.equal(sameBrand.length, 1);
  assert.deepEqual(sameBrand[0].codes, ['t1', 'ti']);
  const sameBrandTip = buildInFlightAffiliateTooltip(sameBrand, 't1/ti');
  assert.deepEqual(sameBrandTip.codes, ['t1', 'ti']);
  assert.equal(sameBrandTip.route, 't1 / ti');
  assert.equal(sameBrandTip.text, 'Affiliate codes: t1 / ti — Trust Wallet (t1, ti)');

  const rawAddr = 'thor1upuw8abcd1234567890kyzarc';
  const rawAff = resolveInFlightAffiliates(`sto/${rawAddr}`);
  const rawTip = buildInFlightAffiliateTooltip(rawAff, `sto/${rawAddr}`);
  assert.deepEqual(rawTip.codes, ['sto', rawAddr]);
  assert.equal(rawTip.text, `Affiliate codes: sto / ${rawAddr} — swap.THORChain.org (sto) + ${rawAddr}`);
});

test('buildHaltsModel and buildInFlightModel do not treat trading-only inbound.halted as a signing halt', () => {
  const currentHeight = 29_110_400;
  // Mirrors THORNode /thorchain/inbound_addresses when HALTBTCTRADING=1 and HALTSIGNINGBTC=0:
  // Halted = isGlobalTradingPaused || isChainTradingPaused -> true even though signing is enabled.
  const tradingOnlyHalts = buildHaltsModel(
    { HALTBTCTRADING: 1, HALTSIGNINGBTC: 0, HALTBTCCHAIN: 0 },
    [{ chain: 'BTC', halted: true, global_trading_paused: false, chain_trading_paused: true }],
    currentHeight,
    6
  );
  assert.equal(tradingOnlyHalts.tradingHaltedChains.has('BTC'), true);
  assert.equal(tradingOnlyHalts.signingHaltedChains.has('BTC'), false);

  const model = buildInFlightModel({
    currentHeight,
    secondsPerBlock: 6,
    pools: [{ asset: 'BTC.BTC', asset_tor_price: '10000000000000' }],
    network: { rune_price_in_tor: '50000000' },
    mimir: { HALTBTCTRADING: 1, HALTSIGNINGBTC: 0, HALTBTCCHAIN: 0 },
    inboundAddresses: [
      { chain: 'BTC', halted: true, global_trading_paused: false, chain_trading_paused: true }
    ],
    outboundQueue: [
      {
        chain: 'BTC',
        coin: { asset: 'BTC.BTC', amount: '10000000' },
        to_address: 'bc1qdest',
        in_hash: 'AAA111',
        memo: 'OUT:AAA111',
        height: currentHeight - 5
      }
    ]
  });
  assert.equal(model.outboundQueue.signingPausedCount, 0);
  assert.equal(model.outboundQueue.byChain[0].signingHalted, false);
  assert.equal(model.outboundQueue.rows[0].status, 'signing');

  // Actual signing halt or full chain halt still marks BTC signing paused.
  const signingHalt = buildHaltsModel(
    { HALTBTCTRADING: 1, HALTSIGNINGBTC: 1 },
    [{ chain: 'BTC', halted: true, chain_trading_paused: true }],
    currentHeight,
    6
  );
  assert.equal(signingHalt.signingHaltedChains.has('BTC'), true);
});

test('buildInFlightModel excludes single-block rapid swaps and keeps multi-block completions', () => {
  const height = 29_143_500;
  const model = buildInFlightModel({
    currentHeight: height,
    mimir: { ENABLEADVSWAPQUEUE: 1, ADVSWAPQUEUERAPIDSWAPMAX: 3 },
    network: { rune_price_in_tor: '50000000' },
    pools: [
      { asset: 'BTC.BTC', status: 'Available', asset_tor_price: '5000000000000' },
      { asset: 'ETH.ETH', status: 'Available', asset_tor_price: '200000000000' }
    ],
    streamingSwaps: [
      {
        // Still open at end of block -> spans > 1 block -> keep.
        tx_id: 'OPEN_MULTI_BLOCK',
        interval: 0,
        quantity: 3,
        count: 1,
        initial_height: height,
        last_height: height,
        source_asset: 'BTC~BTC',
        target_asset: 'ETH~ETH',
        deposit: '1000000',
        in: '333333',
        out: '8000000'
      }
    ],
    completedStreamingSwaps: [
      {
        // Same-block rapid 3/3 (initial_height === completed_height) -> drop.
        tx_id: 'SAME_BLOCK_EXPLICIT',
        interval: 0,
        quantity: 3,
        count: 3,
        initial_height: height,
        last_height: height,
        completed_height: height,
        source_asset: 'BTC~BTC',
        target_asset: 'ETH~ETH',
        deposit: '1000000',
        in: '1000000',
        out: '24000000'
      },
      {
        // Untagged 3/3 rapid swap with no multi-block proof under rapidSwapMax=3 -> drop.
        tx_id: 'SAME_BLOCK_UNTAGGED',
        interval: 0,
        quantity: 3,
        count: 3,
        last_height: height,
        completed_height: height,
        source_asset: 'BTC~BTC',
        target_asset: 'ETH~ETH',
        deposit: '1000000',
        in: '1000000',
        out: '24000000'
      },
      {
        // 2-block rapid 3/3 (initial_height < completed_height) -> keep.
        tx_id: 'TWO_BLOCK_RAPID',
        interval: 0,
        quantity: 3,
        count: 3,
        initial_height: height - 1,
        last_height: height,
        completed_height: height,
        source_asset: 'BTC~BTC',
        target_asset: 'ETH~ETH',
        deposit: '2000000',
        in: '2000000',
        out: '48000000'
      },
      {
        // Rapid 4/4 (> rapidSwapMax=3) -> mathematically > 1 block -> keep.
        tx_id: 'RAPID_OVER_MAX',
        interval: 0,
        quantity: 4,
        count: 4,
        last_height: height,
        completed_height: height,
        source_asset: 'BTC~BTC',
        target_asset: 'ETH~ETH',
        deposit: '1500000',
        in: '1500000',
        out: '36000000'
      },
      {
        // Standard interval=1 swap -> mathematically > 1 block -> keep.
        tx_id: 'STANDARD_INTERVAL_1',
        interval: 1,
        quantity: 2,
        count: 2,
        last_height: height,
        completed_height: height,
        source_asset: 'BTC.BTC',
        target_asset: 'ETH.ETH',
        deposit: '1000000',
        in: '1000000',
        out: '24000000'
      }
    ]
  });

  assert.deepEqual(
    model.marketStreaming.rows.map((r) => r.txId),
    ['OPEN_MULTI_BLOCK', 'TWO_BLOCK_RAPID', 'RAPID_OVER_MAX', 'STANDARD_INTERVAL_1']
  );
  assert.equal(model.marketStreaming.count, 1);
  assert.equal(model.marketStreaming.completedCount, 3);
  assert.equal(model.marketStreaming.succeededCompletedCount, 3);
});

test('buildInFlightModel filters out limit swaps that leak through /thorchain/swaps/streaming when missing from limitSwaps', () => {
  const height = 29_145_994;
  const model = buildInFlightModel({
    currentHeight: height,
    secondsPerBlock: 6,
    pools: [
      { asset: 'ETH.ETH', asset_tor_price: '250000000000' },
      { asset: 'BASE.ETH', asset_tor_price: '250000000000' },
      { asset: 'BCH.BCH', asset_tor_price: '50000000000' },
      { asset: 'TRON.USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T', asset_tor_price: '100000000' },
      { asset: 'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7', asset_tor_price: '100000000' }
    ],
    network: { rune_price_in_tor: '50000000' },
    mimir: {
      ENABLEADVSWAPQUEUE: 1,
      ADVSWAPQUEUERAPIDSWAPMAX: 3,
      STREAMINGSWAPMAXLENGTH: 14400,
      STREAMINGSWAPMAXLENGTHNATIVE: 14400
    },
    // Empty limitSwaps simulates a truncated/stale limit_swaps snapshot
    limitSwaps: { limit_swaps: [] },
    streamingSwaps: [
      {
        // Real on-chain limit swap (1FDCE2...): count (6) > quantity (4) AND 4*14400 > 14400
        tx_id: '1FDCE2A99C8D0082122EC4C8AB9BA8B417C20A71A77AED9F987E801ADB247D1F',
        interval: 14400,
        quantity: 4,
        count: 6,
        last_height: 29_143_319,
        initial_height: 29_133_622,
        source_asset: 'ETH~ETH',
        target_asset: 'BASE~ETH',
        deposit: '5491800',
        in: '0',
        out: '0',
        failed_swaps: [0, 1, 2, 3, 4, 5]
      },
      {
        // Unfilled native limit swap with TTL interval=3600 and qty=6 (21,600 > 14,400)
        tx_id: '8599AB1B_LIMIT_NATIVE',
        interval: 3600,
        quantity: 6,
        count: 0,
        source_asset: 'TRON~USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T',
        target_asset: 'ETH~USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7',
        deposit: '500000000',
        in: '0',
        out: '0'
      },
      {
        // Unfilled L1 limit swap with 3-day TTL interval=43200
        tx_id: '222F7440_LIMIT_L1',
        interval: 43200,
        quantity: 141,
        count: 1,
        source_asset: 'TRON.USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T',
        target_asset: 'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7',
        deposit: '1000000000',
        in: '0',
        out: '0',
        failed_swaps: [0]
      },
      {
        // Genuine market streaming swap: 73 * 100 = 7,300 <= 14,400 and count <= quantity
        tx_id: 'BD4984A6_REAL_MARKET',
        interval: 100,
        quantity: 73,
        count: 1,
        initial_height: height - 10,
        last_height: height - 5,
        source_asset: 'ETH.ETH',
        target_asset: 'BCH.BCH',
        deposit: '100000000',
        in: '1369863',
        out: '6849315'
      }
    ]
  });

  assert.deepEqual(
    model.marketStreaming.rows.map((r) => r.txId),
    ['BD4984A6_REAL_MARKET']
  );
  assert.equal(model.marketStreaming.count, 1);
});
