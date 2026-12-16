import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';

const { parseConsolidatedChainBlock } = await import('../src/shared/chain-stream.js');
const {
  WRITER_STATUS,
  buildRapidSwapHeartbeatStats,
  buildSharedListenerStats,
  buildWsSubscriptionRequests,
  classifyWsControlMessage,
  createGovernanceEventDeduper,
  createWsSubscriptionState,
  deriveTxHashFromBase64,
  extractNewBlockChurnLifecycleEvents,
  extractNewBlockGovernancePayloads,
  extractTxGovernanceEnvelope,
  parseBondBalanceEvents,
  parseBruneExecuteEvents,
  processConsolidatedBlock,
  processGovernanceEvents,
  processNewBlockGovernance,
  resetWsCoverageOnOpen
} = await import('../src/listener.js');
const { BRUNE_CONTRACT_ADDRESS } = await import('../src/shared/thornode-core-snapshot.js');
const { STATUS_CHURN_WAKE_KIND } = await import('../src/shared/status-churn.js');
const { ingestPoolAnalysisHistory } = await import('../src/shared/pool-analysis-ingestion.js');
const { POOL_ANALYSIS_WS_SOURCE } = await import('../src/shared/pool-analysis-block-swaps.js');

function swapEvent(attrs) {
  return {
    type: 'swap',
    attributes: Object.entries(attrs).map(([key, value]) => ({ key, value: String(value) }))
  };
}

function makeNewBlock(height, time, { events = [], txResults = [], omitFinalize = false } = {}) {
  const payload = {
    block_id: { hash: `HASH${height}` },
    block: { header: { height: String(height), time } }
  };
  if (!omitFinalize) {
    payload.result_finalize_block = { events, tx_results: txResults };
  }
  return payload;
}

test('parseConsolidatedChainBlock extracts poolSwaps with exact nanosecond timestamps and distinguishes observed zero vs unobserved income_burn', () => {
  // 1. Observed zero burn + valid swap events
  const zeroBurnBlock = makeNewBlock(28953500, '2026-12-04T19:15:00.987654321Z', {
    events: [
      swapEvent({
        pool: 'BTC.BTC',
        coin: '500000000 THOR.RUNE',
        emit_asset: '250000 BTC.BTC',
        liquidity_fee_in_rune: '2500000'
      }),
      swapEvent({
        pool: 'ETH.ETH',
        coin: '10000000 ETH.ETH',
        emit_asset: '300000000 THOR.RUNE',
        liquidity_fee_in_rune: '3000000'
      })
    ]
  });
  const parsed = parseConsolidatedChainBlock({ data: zeroBurnBlock });
  assert.equal(parsed.incomeBurnObserved, true);
  assert.equal(parsed.incomeBurnE8, '0', 'inspected block without income_burn must record explicit 0');
  assert.equal(parsed.poolSwapsError, '');
  assert.equal(parsed.poolSwaps.height, 28953500);
  assert.equal(parsed.poolSwaps.complete, true);
  assert.equal(parsed.poolSwaps.blockTimeNs, 1796411700987654321n);
  assert.deepEqual(parsed.poolSwaps.pools, [
    { asset: 'BTC.BTC', volumeRuneE8: '500000000', feesRuneE8: '2500000', swapCount: 1 },
    { asset: 'ETH.ETH', volumeRuneE8: '303000000', feesRuneE8: '3000000', swapCount: 1 }
  ]);

  // 2. Positive burn
  const positiveBurnBlock = makeNewBlock(28953501, '2026-12-04T19:15:06.000000000Z', {
    events: [{ type: 'rewards', attributes: [{ key: 'income_burn', value: '987654321' }] }]
  });
  const parsedPositive = parseConsolidatedChainBlock({ data: positiveBurnBlock });
  assert.equal(parsedPositive.incomeBurnObserved, true);
  assert.equal(parsedPositive.incomeBurnE8, '987654321');
  assert.equal(parsedPositive.poolSwaps.swapEventCount, 0);
  assert.equal(parsedPositive.poolSwaps.complete, true);

  // 3. Unobserved payload (missing result_finalize_block) isolates poolSwapsError and keeps burn null
  const headerOnlyBlock = makeNewBlock(28953502, '2026-12-04T19:15:12.000000000Z', { omitFinalize: true });
  const parsedHeaderOnly = parseConsolidatedChainBlock({ data: headerOnlyBlock });
  assert.equal(parsedHeaderOnly.incomeBurnObserved, false);
  assert.equal(parsedHeaderOnly.incomeBurnE8, null);
  assert.equal(parsedHeaderOnly.poolSwaps, null);
  assert.match(parsedHeaderOnly.poolSwapsError, /unavailable/);
});

test('processConsolidatedBlock wires burn, SIPOL, Pool Analysis swaps, and Rujira base-fee WS coverage with consumer failure isolation', async () => {
  const data = makeNewBlock(28953510, '2026-12-04T19:16:00.123456789Z', {
    events: [
      swapEvent({
        pool: 'SOL.SOL',
        coin: '200000000 THOR.RUNE',
        emit_asset: '100000000 SOL.SOL',
        liquidity_fee_in_rune: '1000000'
      })
    ]
  });

  const calls = {
    headers: [],
    sipol: [],
    poolSwaps: [],
    streamStates: [],
    baseFees: [],
    notified: [],
    logs: []
  };
  let released = false;
  const fakeClient = {
    query: async () => ({ rows: [] }),
    release: () => { released = true; }
  };

  const result = await processConsolidatedBlock(data, {
    getClient: async () => fakeClient,
    systemIncomePolActivationHeight: 27636623,
    upsertChainHeader: async (_client, input) => {
      calls.headers.push(input);
      return { height: input.height, blockTime: input.blockTime };
    },
    recordCollectorEventBlock: async () => {},
    saveSystemIncomePolBlock: async (_client, input) => { calls.sipol.push(input); },
    saveFinancialRewardBlocks: async () => { throw new Error('rewards transient error'); },
    poolSwapWriter: {
      writeBlock: async (block, opts) => {
        calls.poolSwaps.push({ block, opts });
        return { persisted: true };
      },
      getStats: () => ({
        pool_swap_blocks_persisted: 7,
        pool_swap_events_seen: 12,
        last_pool_swap_error: ''
      })
    },
    saveChainStreamState: async (_client, state) => { calls.streamStates.push(state); },
    saveParsedRujiraReservePaymentBlock: async () => {},
    recordRujiraBaseFeeWsBlock: async (_client, parsed, opts) => {
      calls.baseFees.push({ height: parsed.header.height, opts });
      return { height: parsed.header.height, events: 0, includedEvents: 0, includedFeeRune: 0 };
    },
    notifyChainHead: async (_client, head) => { calls.notified.push(head); },
    log: (msg) => calls.logs.push(msg)
  });

  assert.equal(released, true);
  assert.equal(result.storedHeader.height, 28953510);
  // Explicit observed '0' burn propagated to BOTH chain_block_headers and system_income_pol_blocks
  assert.equal(calls.headers[0].incomeBurnE8, '0');
  assert.equal(calls.sipol[0].incomeBurnE8, '0');
  // Pool Analysis swap writer received exact nanosecond parsed block
  assert.equal(calls.poolSwaps.length, 1);
  assert.equal(calls.poolSwaps[0].block.blockTimeNs, 1796411760123456789n);
  assert.equal(calls.poolSwaps[0].opts.client, fakeClient);
  assert.equal(calls.poolSwaps[0].opts.source, 'liquify-ws');
  // Stream state includes pool swap writer counters
  assert.equal(calls.streamStates[0].stats.pool_swap_blocks_persisted, 7);
  assert.equal(calls.streamStates[0].stats.pool_swap_events_seen, 12);
  // Rujira base-fee WS coverage recorded even on 0-event blocks
  assert.equal(calls.baseFees.length, 1);
  assert.equal(calls.baseFees[0].height, 28953510);
  // Rewards error was isolated and did not prevent notifyChainHead
  assert.equal(calls.notified.length, 1);
  assert.ok(calls.logs.some((line) => /rewards transient error/.test(line)));

  // Verify base-fee & pool-swap failures are also isolated
  const isolatedLogs = [];
  let notifiedAfterFailures = 0;
  await processConsolidatedBlock(data, {
    getClient: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
    systemIncomePolActivationHeight: 27636623,
    upsertChainHeader: async (_client, input) => ({ height: input.height, blockTime: input.blockTime }),
    recordCollectorEventBlock: async () => {},
    saveSystemIncomePolBlock: async () => {},
    saveFinancialRewardBlocks: async () => {},
    poolSwapWriter: {
      writeBlock: async () => { throw new Error('pool swap db busy'); },
      getStats: () => ({ pool_swap_blocks_persisted: 0, pool_swap_events_seen: 0, last_pool_swap_error: 'pool swap db busy' })
    },
    saveChainStreamState: async () => {},
    saveParsedRujiraReservePaymentBlock: async () => {},
    recordRujiraBaseFeeWsBlock: async () => { throw new Error('base fee lock timeout'); },
    notifyChainHead: async () => { notifiedAfterFailures += 1; },
    log: (msg) => isolatedLogs.push(msg)
  });
  assert.equal(notifiedAfterFailures, 1);
  assert.ok(isolatedLogs.some((line) => /pool swap db busy/.test(line)));
  assert.ok(isolatedLogs.some((line) => /base fee lock timeout/.test(line)));
});

test('resetWsCoverageOnOpen resets both collector and Rujira base-fee WS coverage on reconnect', async () => {
  const order = [];
  let released = false;
  await resetWsCoverageOnOpen({
    getClient: async () => ({ release: () => { released = true; } }),
    resetCollectorEventCoverage: async () => { order.push('collector'); },
    resetRujiraBaseFeeWsCoverage: async () => { order.push('base-fees'); },
    log: () => {}
  });
  assert.deepEqual(order, ['collector', 'base-fees']);
  assert.equal(released, true);
});

test('heartbeat stat builders expose ws_mode, latest_swap_action, and pool swap counters', () => {
  const rapidHeartbeat = buildRapidSwapHeartbeatStats({
    last_block: 28953510,
    last_block_received_at: '2026-12-04T19:16:00.000Z',
    stream_status: 'running',
    blocks_processed: 42,
    streaming_swap_events_seen: 3
  }, {
    ws_mode: 'finalize_block_events',
    last_block: 28953510,
    contiguous_since_height: 28953469,
    contiguous_through_height: 28953509,
    rapid_swaps_ingested: 5,
    thornode_tx_lookups: 1,
    latest_swap_action: { height: 28953510, time: '2026-12-04T19:16:00.000Z' }
  });
  assert.equal(rapidHeartbeat.ws_mode, 'finalize_block_events');
  assert.equal(rapidHeartbeat.contiguous_since_height, 28953469);
  assert.equal(rapidHeartbeat.contiguous_through_height, 28953509);
  assert.deepEqual(rapidHeartbeat.latest_swap_action, { height: 28953510, time: '2026-12-04T19:16:00.000Z' });
  assert.equal(rapidHeartbeat.rapid_swaps_ingested, 5);
  assert.equal(rapidHeartbeat.stream_status, 'running');

  const shared = buildSharedListenerStats({
    last_block: 28953510,
    persisted_headers: 100
  }, {
    pool_swap_blocks_persisted: 99,
    pool_swap_events_seen: 1234,
    last_pool_swap_error: ''
  });
  assert.equal(shared.pool_swap_blocks_persisted, 99);
  assert.equal(shared.pool_swap_events_seen, 1234);
  assert.equal(shared.persisted_headers, 100);
});

test('Pool Analysis Phase 3 routes /health through shared fetchMidgardHealth with minWatermarkMs while keeping daytime WS runs at 0 calls', async () => {
  const cutoff = Date.parse('2026-12-04T00:15:00Z') / 1000;
  const now = '2026-12-04T00:17:00.000Z';
  const assets = ['BTC.BTC'];
  const coreSnapshot = {
    payload: {
      field_meta: { pools: { status: 'fresh', fetched_at: now } },
      pools: [{ asset: 'BTC.BTC', status: 'available', balance_rune: '100000000', balance_asset: '100000000', asset_tor_price: '200000000' }]
    }
  };
  const wsResult = {
    ok: true,
    cutoff,
    source: POOL_ANALYSIS_WS_SOURCE,
    heads: new Map([['BTC.BTC', {
      asset: 'BTC.BTC', day: '2026-12-04', interval_start: '2026-12-04T00:00:00.000Z',
      interval_end: '2026-12-04T00:15:00.000Z', volume_rune_e8: '100000000',
      volume_usd_e2: '50', fees_rune_e8: '1000000', rune_price_usd: '0.5',
      partial: true, source: POOL_ANALYSIS_WS_SOURCE
    }]]),
    stats: { repairedBlocks: 0, missingBlocks: 0 }
  };

  // 1. Daytime WS run with no pending closed days: fetchMidgardHealth is NOT called at all
  let healthCalls = 0;
  await ingestPoolAnalysisHistory({}, {
    rolling: true,
    wsRollups: true,
    assets,
    now,
    coreSnapshot,
    resolveWsRollup: async () => wsResult,
    loadLocalWindow: async () => ({ ok: false }),
    pruneSwapBlocks: async () => ({ prunedBlocks: 0 }),
    loadPendingDays: async () => [],
    loadCompletedDays: async () => [],
    loadBoundarySnapshots: async () => [],
    saveIntradaySnapshot: async () => {},
    saveRollingSnapshot: async () => {},
    upsert: async (_client, rows) => rows.length,
    upsertDepths: async (_client, rows) => rows.length,
    updateSyncState: async () => {},
    fetchMidgardHealth: async () => {
      healthCalls += 1;
      throw new Error('Must not call fetchMidgardHealth when no closed days are pending');
    }
  });
  assert.equal(healthCalls, 0);

  // 2. Rollover run with pending yesterday: calls shared fetchMidgardHealth with minWatermarkMs = today 00:00 UTC
  const healthOptionsSeen = [];
  const sealedRows = [];
  const res = await ingestPoolAnalysisHistory({}, {
    rolling: true,
    wsRollups: true,
    assets,
    now,
    healthNow: now,
    coreSnapshot,
    historyRequestLimit: 20,
    resolveWsRollup: async () => wsResult,
    loadLocalWindow: async () => ({ ok: false }),
    auditDayParity: async () => ({ day: '2026-12-03', covered: false, compared_pools: 0 }),
    pruneSwapBlocks: async () => ({ prunedBlocks: 0 }),
    loadPendingDays: async () => [{ asset: 'BTC.BTC', lane: 'swaps', day: '2026-12-03' }],
    loadCompletedDays: async () => [],
    loadBoundarySnapshots: async () => [],
    saveIntradaySnapshot: async () => {},
    saveRollingSnapshot: async () => {},
    upsert: async (_client, rows) => { sealedRows.push(...rows); return rows.length; },
    upsertDepths: async (_client, rows) => rows.length,
    updateSyncState: async () => {},
    fetchMidgardHealth: async (_client, opts) => {
      healthOptionsSeen.push(opts);
      return { database: true, inSync: true, lastAggregated: { height: 28953500, timestamp: cutoff } };
    },
    fetchSwapHistory: async () => ({
      pages: 1,
      rows: [{
        asset: 'BTC.BTC', day: '2026-12-03', volume_rune_e8: '100000000', volume_usd_e2: '50',
        fees_rune_e8: '1000000', rune_price_usd: '0.5',
        interval_start: '2026-12-03T00:00:00.000Z', interval_end: '2026-12-04T00:00:00.000Z',
        partial: false, source: 'liquify-midgard-swaps'
      }]
    })
  });
  assert.equal(healthOptionsSeen.length, 1);
  assert.equal(healthOptionsSeen[0].minWatermarkMs, Date.parse('2026-12-04T00:00:00Z'));
  assert.equal(res.historical_requests, 1);
  assert.equal(sealedRows.find((r) => r.day === '2026-12-03')?.completed_at, now);
});

test('H2: buildWsSubscriptionRequests subscribes solely to NewBlock and classifies JSON-RPC ack/error frames', () => {
  const subs = buildWsSubscriptionRequests({ nodeVotesWsIngestionEnabled: true });
  assert.equal(subs.length, 1);
  assert.deepEqual(subs.map((s) => s.id), [1]);
  assert.equal(subs[0].params.query, "tm.event='NewBlock'");

  // Verify JSON-RPC subscription ack and error classification
  const subState = createWsSubscriptionState(subs);
  assert.deepEqual(classifyWsControlMessage({ jsonrpc: '2.0', id: 1, result: {} }, subState), {
    kind: 'subscribed',
    id: '1',
    query: "tm.event='NewBlock'"
  });
  assert.deepEqual(classifyWsControlMessage({
    jsonrpc: '2.0',
    id: 1,
    error: { code: -32603, message: 'Internal error', data: 'max_subscriptions_per_client 5 reached' }
  }, subState), {
    kind: 'error',
    id: '1',
    query: "tm.event='NewBlock'",
    error: 'Internal error: max_subscriptions_per_client 5 reached'
  });
  assert.equal(classifyWsControlMessage({ jsonrpc: '2.0', id: 1, result: { data: { value: {} } } }, subState), null);
});

test('NewBlock embedded tx_results extracts governance/version/bond/bRUNE/validator_updates with sha256 tx hashes and skips failed txs', async () => {
  const rawTxSetVersion = Buffer.from('set-version-tx-bytes').toString('base64');
  const rawTxFailed = Buffer.from('failed-tx-bytes').toString('base64');
  const rawTxBondAndBrune = Buffer.from('bond-and-brune-tx-bytes').toString('base64');
  const expectedSetVersionHash = deriveTxHashFromBase64(rawTxSetVersion);
  const expectedBondHash = deriveTxHashFromBase64(rawTxBondAndBrune);
  assert.match(expectedSetVersionHash, /^[0-9A-F]{64}$/);
  assert.notEqual(expectedSetVersionHash, expectedBondHash);

  const newBlockData = {
    block: {
      header: { height: '29073539', time: '2026-12-13T05:47:12.000Z' },
      data: { txs: [rawTxSetVersion, rawTxFailed, rawTxBondAndBrune] }
    },
    result_finalize_block: {
      tx_results: [
        {
          code: 0,
          events: [
            // Gas fee bond_cost must NOT trigger a bond wake!
            {
              type: 'bond',
              attributes: [
                { key: 'bond_type', value: 'bond_cost' },
                { key: 'node_address', value: 'thor1568xker7995aj562a3x0eeezxuhtaxl6wtzhk6' },
                { key: 'amount', value: '2000000' }
              ]
            },
            {
              type: 'set_version',
              attributes: [
                { key: 'thor_address', value: 'thor1568xker7995aj562a3x0eeezxuhtaxl6wtzhk6' },
                { key: 'version', value: '3.22.2' }
              ]
            }
          ]
        },
        // Failed tx (code != 0) must be skipped completely!
        {
          code: 5,
          events: [
            {
              type: 'set_version',
              attributes: [
                { key: 'thor_address', value: 'thor1failedvalidatorxxxxxxxxxxxxxxxxxxxx' },
                { key: 'version', value: '9.9.9' }
              ]
            }
          ]
        },
        {
          code: 0,
          events: [
            {
              type: 'bond',
              attributes: [
                { key: 'bond_type', value: 'bond_paid' },
                { key: 'node_address', value: 'thor1qu2zan5nnlt9l508chgpvyz5q7ecyr0pyfncp3' },
                { key: 'bond_address', value: 'thor1cqtk4gy47rq265dnjh8zzjnkl7jfmvu8w3p09q' },
                { key: 'amount', value: '3600000000000' }
              ]
            },
            {
              type: 'execute',
              attributes: [
                { key: '_contract_address', value: 'thor1unrelatedcontract000000000000000000000000000000000000' }
              ]
            },
            {
              type: 'execute',
              attributes: [
                { key: '_contract_address', value: BRUNE_CONTRACT_ADDRESS }
              ]
            }
          ]
        }
      ],
      events: [],
      validator_updates: [{ pub_key: { ed25519: 'abc' }, power: '100' }]
    }
  };

  const extracted = extractNewBlockGovernancePayloads(newBlockData, {
    blockHeight: 29073539,
    blockTime: '2026-12-13T05:47:12.000Z'
  });
  assert.equal(extracted.txPayloads.length, 2, 'failed tx (code:5) must be skipped');
  assert.equal(extracted.txPayloads[0].envelope.txId, expectedSetVersionHash);
  assert.equal(extracted.txPayloads[1].envelope.txId, expectedBondHash);
  assert.equal(extracted.validatorUpdates.length, 1);

  assert.equal(parseBondBalanceEvents(extracted.txPayloads[0].events, extracted.txPayloads[0].envelope).length, 0, 'bond_cost must be ignored');
  assert.equal(parseBondBalanceEvents(extracted.txPayloads[1].events, extracted.txPayloads[1].envelope).length, 1, 'bond_paid must be captured');
  assert.equal(parseBruneExecuteEvents(extracted.txPayloads[1].events, extracted.txPayloads[1].envelope).length, 1, 'only BRUNE_CONTRACT_ADDRESS execute must be captured');

  const wakes = [];
  const persistedVersions = [];
  const deduper = createGovernanceEventDeduper();
  const results = await processNewBlockGovernance(newBlockData, {
    blockHeight: 29073539,
    blockTime: '2026-12-13T05:47:12.000Z'
  }, {
    deduper,
    recordMetrics: false,
    voteLiveWakeEnabled: true,
    getClient: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
    enrichRowsWithNodeMetadata: async (rows) => rows,
    upsertNodeVersionUpdates: async (_client, rows) => {
      persistedVersions.push(...rows);
      return rows.length;
    },
    notifyClient: { query: async () => ({ rows: [] }) },
    notifyWorkWake: async (_client, payload) => {
      wakes.push(payload);
      return { ok: true, notified: true };
    },
    log: () => {}
  });

  assert.equal(results.length, 3);
  assert.equal(persistedVersions.length, 1);
  assert.equal(persistedVersions[0].version, '3.22.2');
  assert.equal(wakes.length, 3);
  assert.deepEqual(wakes[0].eventKinds, ['set_version']);
  assert.equal(wakes[0].versionChanged, true);
  assert.deepEqual(wakes[1].eventKinds.sort(), ['bond', 'brune_execute']);
  assert.equal(wakes[1].bondChanged, true);
  assert.equal(wakes[1].bruneChanged, true);
  assert.deepEqual(wakes[2].eventKinds, ['validator_updates']);
  assert.equal(wakes[2].churnChanged, true);
});

test('B4/H1/H2: processGovernanceEvents deduplicates Tx vs finalize_block, preserves vote persistence when enrichment fails, captures exact set_version/UpdateNodeAccountStatus shapes, and emits wake strictly post-commit', async () => {
  const deduper = createGovernanceEventDeduper();
  const order = [];
  const wakes = [];
  const upsertedVotes = [];
  const upsertedProtocol = [];

  const fakeClient = {
    query: async () => ({ rows: [] }),
    release: () => order.push('client:release')
  };

  // 1. Plaintext + base64 Tx with propose_upgrade + approve_upgrade + set_version;
  // enrichment throws, yet vote STILL persists and wake fires strictly post-commit after client release!
  const txMessage = {
    result: {
      events: { 'tx.hash': ['ABCDEF123456'] }
    }
  };
  const txData = {
    TxResult: {
      height: '28965500',
      index: 1,
      result: {
        events: [
          {
            type: 'propose_upgrade',
            attributes: [
              { key: 'thor_address', value: 'thor1validator1xxxxxxxxxxxxxxxxxxxxxxxx' },
              { key: 'name', value: '3.22.0' },
              { key: 'height', value: '29100000' },
              { key: 'info', value: 'release 3.22.0' }
            ]
          },
          {
            type: 'approve_upgrade',
            attributes: [
              { key: 'thor_address', value: 'thor1validator1xxxxxxxxxxxxxxxxxxxxxxxx' },
              { key: 'name', value: '3.22.0' }
            ]
          },
          {
            type: 'set_version',
            attributes: [
              { key: Buffer.from('thor_address').toString('base64'), value: Buffer.from('thor1validator1xxxxxxxxxxxxxxxxxxxxxxxx').toString('base64') },
              { key: Buffer.from('version').toString('base64'), value: Buffer.from('3.22.0').toString('base64') }
            ]
          }
        ]
      }
    }
  };

  const { events: txEvents, envelope: txEnvelope } = extractTxGovernanceEnvelope(txMessage, txData, {
    fallbackBlockTime: '2026-12-05T16:20:00.000Z'
  });

  const txResult = await processGovernanceEvents(txEvents, txEnvelope, {
    deduper,
    recordMetrics: false,
    voteLiveWakeEnabled: true,
    getClient: async () => {
      order.push('client:acquire');
      return fakeClient;
    },
    enrichRowsWithNodeMetadata: async () => {
      throw new Error('simulated metadata outage');
    },
    upsertNodeVotes: async (_client, rows) => {
      order.push('votes:commit');
      upsertedVotes.push(...rows);
      return rows.length;
    },
    upsertProtocolMimirChanges: async (_client, rows) => {
      order.push('protocol:commit');
      upsertedProtocol.push(...rows);
      return rows.length;
    },
    notifyClient: { query: async () => ({ rows: [] }) },
    notifyWorkWake: async (_client, payload) => {
      order.push('wake:notify');
      wakes.push(payload);
      return { ok: true, notified: true };
    },
    log: () => {}
  });

  assert.equal(txResult.votesCommitted, 1);
  assert.equal(txResult.proposalsObserved, 1);
  assert.equal(txResult.versionsObserved, 1);
  assert.equal(txResult.woke, true);
  assert.equal(upsertedVotes.length, 1);
  assert.deepEqual(order, ['client:acquire', 'votes:commit', 'client:release', 'wake:notify']);
  assert.equal(wakes[0].kind, 'vote');
  assert.equal(wakes[0].height, 28965500);
  assert.equal(wakes[0].versionChanged, true);
  assert.ok(wakes[0].eventKinds.includes('propose_upgrade'));
  assert.ok(wakes[0].eventKinds.includes('approve_upgrade'));
  assert.ok(wakes[0].eventKinds.includes('set_version'));

  // 2. Duplicate delivery of the exact same Tx (from overlapping approve_upgrade subscription) is deduped!
  const dupResult = await processGovernanceEvents(txEvents, txEnvelope, {
    deduper,
    recordMetrics: false,
    voteLiveWakeEnabled: true,
    getClient: async () => fakeClient,
    upsertNodeVotes: async () => { throw new Error('must not duplicate upsert'); },
    notifyClient: { query: async () => ({ rows: [] }) },
    notifyWorkWake: async () => { throw new Error('must not duplicate wake'); },
    log: () => {}
  });
  assert.equal(dupResult.votesCommitted, 0);
  assert.equal(dupResult.versionsObserved, 0);
  assert.equal(dupResult.woke, false);

  // 3. Finalize block delivery with duplicate set_version (deduped!) + NEW UpdateActiveValidatorVersions set_version
  //    + UpdateNodeAccountStatus with exact ThorNode keys (Address, Former:, Current:) + halt set_mimir!
  const finalizeEvents = [
    // Same validator + version at same height -> deduped against Tx delivery!
    {
      type: 'set_version',
      attributes: [
        { key: 'thor_address', value: 'thor1validator1xxxxxxxxxxxxxxxxxxxxxxxx' },
        { key: 'version', value: '3.22.0' }
      ]
    },
    // Different validator updated via UpdateActiveValidatorVersions in finalize_block -> captured!
    {
      type: 'set_version',
      attributes: [
        { key: 'thor_address', value: 'thor1validator2xxxxxxxxxxxxxxxxxxxxxxxx' },
        { key: 'version', value: '3.22.0' }
      ]
    },
    // Exact ThorNode manager_validator_current.go attributes (Address, Former:, Current:)
    {
      type: 'UpdateNodeAccountStatus',
      attributes: [
        { key: Buffer.from('Address').toString('base64'), value: Buffer.from('thor1validator3xxxxxxxxxxxxxxxxxxxxxxxx').toString('base64') },
        { key: Buffer.from('Former:').toString('base64'), value: Buffer.from('Standby').toString('base64') },
        { key: Buffer.from('Current:').toString('base64'), value: Buffer.from('Active').toString('base64') }
      ]
    },
    {
      type: 'set_mimir',
      attributes: [
        { key: 'key', value: 'HALTBTCTRADING' },
        { key: 'value', value: '1' }
      ]
    }
  ];

  const finalizeResult = await processGovernanceEvents(finalizeEvents, {
    height: 28965500,
    blockTime: '2026-12-05T16:20:00.000Z',
    origin: 'finalize_block',
    source: 'ws'
  }, {
    deduper,
    recordMetrics: false,
    voteLiveWakeEnabled: true,
    getClient: async () => fakeClient,
    upsertProtocolMimirChanges: async (_client, rows) => {
      upsertedProtocol.push(...rows);
      return rows.length;
    },
    notifyClient: { query: async () => ({ rows: [] }) },
    notifyWorkWake: async (_client, payload) => {
      wakes.push(payload);
      return { ok: true, notified: true };
    },
    log: () => {}
  });

  assert.equal(finalizeResult.versionsObserved, 1, 'duplicate set_version from Tx must be deduped');
  assert.equal(finalizeResult.statusChangesObserved, 1);
  assert.equal(finalizeResult.protocolCommitted, 1);
  assert.equal(finalizeResult.woke, true);
  const finalizeWake = wakes.at(-1);
  assert.equal(finalizeWake.versionChanged, true);
  assert.equal(finalizeWake.versionFromFinalizeBlock, true);
  assert.equal(finalizeWake.churnChanged, true);
  assert.equal(finalizeWake.mimirChanged, true);
  assert.equal(finalizeWake.statusHaltChanged, true);
  assert.deepEqual(finalizeWake.expectedMimirValues, { HALTBTCTRADING: '1' });
  assert.ok(finalizeWake.eventKinds.includes('UpdateNodeAccountStatus'));
  assert.ok(finalizeWake.eventKinds.includes('set_mimir'));
  assert.ok(finalizeWake.nodes.includes('thor1validator3xxxxxxxxxxxxxxxxxxxxxxxx'));

  // 4. Failed vote DB write must NEVER emit wake and must release dedup key for retry.
  const failedWakeCountBefore = wakes.length;
  const failedVoteEvents = [{
    type: 'set_node_mimir',
    attributes: [
      { key: 'key', value: 'ADR030' },
      { key: 'value', value: '1' },
      { key: 'address', value: 'thor1validator4xxxxxxxxxxxxxxxxxxxxxxxx' }
    ]
  }];
  const failedResult = await processGovernanceEvents(failedVoteEvents, {
    txId: 'FAILTX1',
    height: 28965501,
    origin: 'tx',
    source: 'ws'
  }, {
    deduper,
    recordMetrics: false,
    voteLiveWakeEnabled: true,
    getClient: async () => fakeClient,
    enrichRowsWithNodeMetadata: async (rows) => rows,
    upsertNodeVotes: async () => { throw new Error('db write timeout'); },
    notifyClient: { query: async () => ({ rows: [] }) },
    notifyWorkWake: async (_client, payload) => {
      wakes.push(payload);
      return { ok: true, notified: true };
    },
    log: () => {}
  });
  assert.equal(failedResult.votesCommitted, 0);
  assert.equal(failedResult.woke, false);
  assert.equal(wakes.length, failedWakeCountBefore);
});

test('B1: processConsolidatedBlock distinguishes complete_empty, complete_nonempty, incomplete ({persisted:false}), and failed per writer', async () => {
  const data = makeNewBlock(28953520, '2026-12-04T19:17:00.000000000Z', {
    events: [
      swapEvent({
        pool: 'BTC.BTC',
        coin: '100000000 THOR.RUNE',
        emit_asset: '50000000 BTC.BTC',
        liquidity_fee_in_rune: '1000000'
      })
    ]
  });

  const savedStates = [];
  let headNotified = 0;

  const res = await processConsolidatedBlock(data, {
    getClient: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
    systemIncomePolActivationHeight: 27636623,
    upsertChainHeader: async (_client, input) => ({ height: input.height, blockTime: input.blockTime }),
    recordCollectorEventBlock: async () => ({ events: 0 }),
    saveSystemIncomePolBlock: async () => {},
    saveFinancialRewardBlocks: async () => { throw new Error('rewards db deadlocked'); },
    poolSwapWriter: {
      // Astra B1 exact failure mode: resolves successfully with { persisted: false, swapEventCount: 0 }!
      writeBlock: async () => ({ persisted: false, swapEventCount: 0 }),
      getStats: () => ({ pool_swap_blocks_persisted: 0, pool_swap_events_seen: 0 })
    },
    saveChainStreamState: async (_client, state) => { savedStates.push(state); },
    saveParsedRujiraReservePaymentBlock: async () => {},
    recordRujiraBaseFeeWsBlock: async () => ({ height: 28953520, events: 0, includedEvents: 0 }),
    notifyChainHead: async () => { headNotified += 1; },
    log: () => {}
  });

  assert.equal(headNotified, 1);
  assert.equal(res.writerStatus.header, WRITER_STATUS.COMPLETE_NONEMPTY);
  assert.equal(res.writerStatus.collector, WRITER_STATUS.COMPLETE_EMPTY);
  assert.equal(res.writerStatus.financial_rewards, WRITER_STATUS.FAILED);
  assert.equal(res.writerStatus.pool_swaps, WRITER_STATUS.INCOMPLETE, 'persisted:false must NEVER be recorded as complete_empty');
  assert.equal(res.writerStatus.base_fees, WRITER_STATUS.COMPLETE_EMPTY);
  assert.ok(!savedStates[0].stats.complete_writers.includes('pool_swaps'));
  assert.ok(!savedStates[0].stats.complete_writers.includes('financial_rewards'));
  assert.ok(savedStates[0].stats.incomplete_writers.includes('pool_swaps'));
  assert.ok(savedStates[0].stats.incomplete_writers.includes('financial_rewards'));
});

test('extractNewBlockChurnLifecycleEvents and processConsolidatedBlock emit post-commit status_churn_watch wakes on churn events and ignore non-churn events', async () => {
  // Non-churn events (Whitelisted->Standby, non-MIGRATE scheduled_outbound, failed tx code!=0) produce zero churn events.
  const quietBlock = {
    block: {
      header: { height: '29080800', time: '2026-12-13T13:00:00.000000000Z' },
      data: { txs: [] }
    },
    result_finalize_block: {
      tx_results: [
        {
          code: 5,
          events: [{ type: 'tss_keygen_success', attributes: [{ key: 'pubkey', value: 'thorpub1failed' }] }]
        }
      ],
      events: [
        {
          type: 'UpdateNodeAccountStatus',
          attributes: [
            { key: 'Address', value: 'thor1newbond' },
            { key: 'Former:', value: 'Whitelisted' },
            { key: 'Current:', value: 'Standby' }
          ]
        },
        {
          type: 'scheduled_outbound',
          attributes: [{ key: 'memo', value: 'OUT:ABCDEF' }]
        }
      ]
    }
  };
  assert.deepEqual(extractNewBlockChurnLifecycleEvents(quietBlock), []);

  // Churn lifecycle events across tx_results and finalize_block events trigger a post-commit wake after notifyChainHead.
  const churnBlock = {
    block: {
      header: { height: '29080839', time: '2026-12-13T13:04:00.000000000Z' },
      data: { txs: [] }
    },
    result_finalize_block: {
      tx_results: [
        {
          code: 0,
          events: [
            { type: 'tss_keygen_success', attributes: [{ key: 'pubkey', value: 'thorpub1init1' }, { key: 'height', value: '29080830' }] },
            { type: 'ActiveVault', attributes: [{ key: 'add new asgard vault', value: 'thorpub1init1' }] },
            { type: 'InactiveVault', attributes: [{ key: 'set asgard vault to inactive', value: 'thorpub1old1' }] },
            { type: 'security', attributes: [{ key: 'msg', value: 'init vault chains mismatch' }] }
          ]
        }
      ],
      events: [
        {
          type: 'UpdateNodeAccountStatus',
          attributes: [
            { key: 'Address', value: 'thor1ready01' },
            { key: 'Former:', value: 'Standby' },
            { key: 'Current:', value: 'Ready' }
          ]
        },
        {
          type: 'scheduled_outbound',
          attributes: [{ key: 'memo', value: 'MIGRATE:29080839' }]
        }
      ]
    }
  };

  const detected = extractNewBlockChurnLifecycleEvents(churnBlock);
  assert.deepEqual(detected.sort(), [
    'ActiveVault',
    'InactiveVault',
    'UpdateNodeAccountStatus',
    'scheduled_outbound',
    'security',
    'tss_keygen_success'
  ]);

  const order = [];
  const wakes = [];
  await processConsolidatedBlock(churnBlock, {
    getClient: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
    systemIncomePolActivationHeight: 27636623,
    upsertChainHeader: async (_client, input) => {
      order.push('upsertHeader');
      return { height: input.height, blockTime: input.blockTime };
    },
    recordCollectorEventBlock: async () => ({ events: 0 }),
    saveSystemIncomePolBlock: async () => {},
    saveFinancialRewardBlocks: async () => {},
    poolSwapWriter: {
      writeBlock: async () => ({ status: WRITER_STATUS.COMPLETE_EMPTY }),
      getStats: () => ({})
    },
    affiliateEventWriter: {
      writeBlock: async () => ({ status: WRITER_STATUS.COMPLETE_EMPTY }),
      getStats: () => ({})
    },
    saveChainStreamState: async () => { order.push('saveStreamState'); },
    saveParsedRujiraReservePaymentBlock: async () => {},
    recordRujiraBaseFeeWsBlock: async () => ({ height: 29080839, events: 0, includedEvents: 0 }),
    notifyChainHead: async () => { order.push('notifyHead'); },
    notifyWorkWake: async (_client, payload) => {
      order.push('notifyWorkWake');
      wakes.push(payload);
      return { ok: true, notified: true };
    },
    log: () => {}
  });

  assert.deepEqual(order, ['upsertHeader', 'saveStreamState', 'notifyHead', 'notifyWorkWake']);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].kind, STATUS_CHURN_WAKE_KIND);
  assert.equal(wakes[0].height, 29080839);
  assert.equal(wakes[0].forceWarm, true);
  assert.equal(wakes[0].churnEvent, true);
  assert.deepEqual(wakes[0].eventKinds.sort(), [
    'ActiveVault',
    'InactiveVault',
    'UpdateNodeAccountStatus',
    'scheduled_outbound',
    'security',
    'tss_keygen_success'
  ]);
});
