import assert from 'node:assert/strict';
import test from 'node:test';

function event(type, attrs) {
  return {
    type,
    attributes: Object.entries(attrs).map(([key, value]) => ({
      key,
      value: String(value)
    }))
  };
}

test('parseRujiraReservePaymentBlock reads Base Layer collector transfer events', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    BASE_LAYER_REVENUE_COLLECTOR,
    TC_RESERVE_MODULE,
    parseRujiraReservePaymentBlock
  } = await import('../src/shared/rujira-reserve-payments.js');

  const block = {
    result: {
      finalize_block_events: [
        event('transfer', {
          amount: '100rune',
          sender: 'thor1unrelated',
          recipient: TC_RESERVE_MODULE,
          mode: 'EndBlock'
        }),
        event('transfer', {
          amount: '609308000rune',
          sender: BASE_LAYER_REVENUE_COLLECTOR,
          recipient: TC_RESERVE_MODULE,
          mode: 'EndBlock'
        }),
        event('reserve', {
          amount: '609308000',
          coin: '609308000 THOR.RUNE',
          from: BASE_LAYER_REVENUE_COLLECTOR,
          to: TC_RESERVE_MODULE,
          memo: 'RESERVE',
          id: 'ABC123',
          mode: 'EndBlock'
        }),
        event('transfer', {
          amount: '89rune',
          sender: TC_RESERVE_MODULE,
          recipient: 'thor1node',
          mode: 'EndBlock'
        })
      ]
    }
  };

  const parsed = parseRujiraReservePaymentBlock(25982820, block, {
    blockTime: '2026-04-30T18:32:34.605Z',
    source: 'test'
  });

  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].height, 25982820);
  assert.equal(parsed.events[0].tx_id, 'ABC123');
  assert.equal(parsed.events[0].amount_base, '609308000');
  assert.equal(parsed.events[0].amount_rune, 6.09308);
  assert.equal(parsed.events[0].sender, BASE_LAYER_REVENUE_COLLECTOR);
  assert.equal(parsed.events[0].recipient, TC_RESERVE_MODULE);
  assert.equal(parsed.scan.transfer_event_count, 1);
  assert.equal(parsed.scan.reserve_event_count, 1);
  assert.equal(parsed.scan.matched_transfer_event_count, 1);
  assert.equal(parsed.scan.unmatched_transfer_event_count, 0);
});

test('parseRujiraReservePaymentBlock records the post-cutover Reserve and POL split', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    BASE_LAYER_REVENUE_COLLECTOR,
    TC_RESERVE_MODULE,
    THORCHAIN_POL_FUND,
    parseRujiraReservePaymentBlock
  } = await import('../src/shared/rujira-reserve-payments.js');

  const thorchainPolFund = 'thor1glpf75rxtuu0mahvf0cqg27ek22x9w0uc5rkpcf9g0d9499pqcdql3fgen';
  assert.equal(THORCHAIN_POL_FUND, thorchainPolFund);
  const parsed = parseRujiraReservePaymentBlock(27410412, {
    result: {
      finalize_block_events: [
        event('transfer', {
          amount: '390154666rune',
          sender: BASE_LAYER_REVENUE_COLLECTOR,
          recipient: TC_RESERVE_MODULE,
          mode: 'EndBlock'
        }),
        event('reserve', {
          amount: '390154666',
          coin: '390154666 THOR.RUNE',
          from: BASE_LAYER_REVENUE_COLLECTOR,
          to: TC_RESERVE_MODULE,
          memo: 'RESERVE',
          id: 'POSTCUTOVER',
          mode: 'EndBlock'
        }),
        event('transfer', {
          amount: '195077334rune',
          sender: BASE_LAYER_REVENUE_COLLECTOR,
          recipient: thorchainPolFund,
          mode: 'EndBlock'
        })
      ]
    }
  }, {
    blockTime: '2026-08-13T12:27:11.22025798Z',
    source: 'test'
  });

  assert.deepEqual(parsed.events.map((row) => ({
    paymentType: row.payment_type,
    recipient: row.recipient,
    amountBase: row.amount_base
  })), [
    {
      paymentType: 'reserve',
      recipient: TC_RESERVE_MODULE,
      amountBase: '390154666'
    },
    {
      paymentType: 'pol',
      recipient: thorchainPolFund,
      amountBase: '195077334'
    }
  ]);
  assert.equal(parsed.scan.pol_transfer_event_count, 1);
});

test('parseRujiraReservePaymentBlock records catch-up settlements emitted by a transaction', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    BASE_LAYER_REVENUE_COLLECTOR,
    TC_RESERVE_MODULE,
    THORCHAIN_POL_FUND,
    parseRujiraReservePaymentBlock
  } = await import('../src/shared/rujira-reserve-payments.js');

  const parsed = parseRujiraReservePaymentBlock(27545366, {
    result: {
      txs_results: [{
        events: [
          event('transfer', {
            amount: '220940513333rune',
            sender: BASE_LAYER_REVENUE_COLLECTOR,
            recipient: TC_RESERVE_MODULE,
            msg_index: '5'
          }),
          event('reserve', {
            amount: '220940513333',
            coin: '220940513333 THOR.RUNE',
            from: BASE_LAYER_REVENUE_COLLECTOR,
            contributor_address: BASE_LAYER_REVENUE_COLLECTOR,
            to: TC_RESERVE_MODULE,
            memo: 'RESERVE',
            id: '3E261FBBDFC92578FDD0C32A3A9DE3E8B9DC6A472E02750C5869B8170AB45CA7',
            msg_index: '5'
          }),
          event('transfer', {
            amount: '110470256667rune',
            sender: BASE_LAYER_REVENUE_COLLECTOR,
            recipient: THORCHAIN_POL_FUND,
            msg_index: '5'
          })
        ]
      }],
      finalize_block_events: []
    }
  }, {
    blockTime: '2026-08-23T10:33:08.290494566Z',
    source: 'test'
  });

  assert.deepEqual(parsed.events.map((row) => ({
    paymentType: row.payment_type,
    recipient: row.recipient,
    amountBase: row.amount_base
  })), [
    {
      paymentType: 'reserve',
      recipient: TC_RESERVE_MODULE,
      amountBase: '220940513333'
    },
    {
      paymentType: 'pol',
      recipient: THORCHAIN_POL_FUND,
      amountBase: '110470256667'
    }
  ]);
});

test('parseRujiraReservePaymentBlock reads transaction settlements from a live NewBlock payload', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    BASE_LAYER_REVENUE_COLLECTOR,
    TC_RESERVE_MODULE,
    parseRujiraReservePaymentBlock
  } = await import('../src/shared/rujira-reserve-payments.js');

  const parsed = parseRujiraReservePaymentBlock(27545366, {
    block: {
      header: {
        height: '27545366',
        time: '2026-08-23T10:33:08.290494566Z'
      }
    },
    result_finalize_block: {
      tx_results: [{
        events: [
          event('transfer', {
            amount: '220940513333rune',
            sender: BASE_LAYER_REVENUE_COLLECTOR,
            recipient: TC_RESERVE_MODULE
          }),
          event('reserve', {
            amount: '220940513333',
            coin: '220940513333 THOR.RUNE',
            from: BASE_LAYER_REVENUE_COLLECTOR,
            to: TC_RESERVE_MODULE,
            memo: 'RESERVE',
            id: 'CATCHUP'
          })
        ]
      }],
      events: []
    }
  }, { source: 'test' });

  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].amount_rune, 2209.40513333);
  assert.equal(parsed.events[0].block_time, '2026-08-23T10:33:08.290Z');
});

test('parseRujiraReservePaymentBlock does not pair Reserve evidence across transactions', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    BASE_LAYER_REVENUE_COLLECTOR,
    TC_RESERVE_MODULE,
    parseRujiraReservePaymentBlock
  } = await import('../src/shared/rujira-reserve-payments.js');

  const parsed = parseRujiraReservePaymentBlock(27545366, {
    result: {
      txs_results: [
        {
          events: [event('transfer', {
            amount: '100000000rune',
            sender: BASE_LAYER_REVENUE_COLLECTOR,
            recipient: TC_RESERVE_MODULE
          })]
        },
        {
          events: [event('reserve', {
            amount: '100000000',
            coin: '100000000 THOR.RUNE',
            from: BASE_LAYER_REVENUE_COLLECTOR,
            to: TC_RESERVE_MODULE,
            memo: 'RESERVE',
            id: 'SECOND_TX'
          })]
        }
      ]
    }
  }, {
    blockTime: '2026-08-23T10:33:08.290494566Z',
    source: 'test'
  });

  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].tx_id, 'SECOND_TX');
  assert.equal(parsed.events[0].raw_event.transfer, null);
  assert.equal(parsed.scan.matched_transfer_event_count, 0);
  assert.equal(parsed.scan.unmatched_transfer_event_count, 1);
  assert.equal(parsed.scan.reserve_only_event_count, 1);
});

test('parseRujiraReservePaymentBlock ignores settlement events from failed transactions', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    BASE_LAYER_REVENUE_COLLECTOR,
    TC_RESERVE_MODULE,
    parseRujiraReservePaymentBlock
  } = await import('../src/shared/rujira-reserve-payments.js');

  const parsed = parseRujiraReservePaymentBlock(27545366, {
    result: {
      txs_results: [{
        code: 5,
        events: [
          event('transfer', {
            amount: '100000000rune',
            sender: BASE_LAYER_REVENUE_COLLECTOR,
            recipient: TC_RESERVE_MODULE
          }),
          event('reserve', {
            amount: '100000000',
            coin: '100000000 THOR.RUNE',
            from: BASE_LAYER_REVENUE_COLLECTOR,
            to: TC_RESERVE_MODULE,
            memo: 'RESERVE',
            id: 'ROLLED_BACK'
          })
        ]
      }]
    }
  }, {
    blockTime: '2026-08-23T10:33:08.290494566Z',
    source: 'test'
  });

  assert.equal(parsed.events.length, 0);
  assert.equal(parsed.scan.matched_event_count, 0);
});

test('parseRujiraReservePaymentBlock does not classify POL transfers before the cutover', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    BASE_LAYER_REVENUE_COLLECTOR,
    parseRujiraReservePaymentBlock
  } = await import('../src/shared/rujira-reserve-payments.js');

  const parsed = parseRujiraReservePaymentBlock(27410411, {
    result: {
      finalize_block_events: [
        event('transfer', {
          amount: '195077334rune',
          sender: BASE_LAYER_REVENUE_COLLECTOR,
          recipient: 'thor1glpf75rxtuu0mahvf0cqg27ek22x9w0uc5rkpcf9g0d9499pqcdql3fgen',
          mode: 'EndBlock'
        })
      ]
    }
  }, {
    blockTime: '2026-08-13T12:26:59Z',
    source: 'test'
  });

  assert.equal(parsed.events.length, 0);
  assert.equal(parsed.scan.pol_transfer_event_count, 0);
});

test('parseRujiraReservePaymentBlock falls back to reserve event when transfer is absent', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    BASE_LAYER_REVENUE_COLLECTOR,
    TC_RESERVE_MODULE,
    parseRujiraReservePaymentBlock
  } = await import('../src/shared/rujira-reserve-payments.js');

  const parsed = parseRujiraReservePaymentBlock(25982921, {
    result: {
      finalize_block_events: [
        event('reserve', {
          amount: '592640000',
          coin: '592640000 THOR.RUNE',
          contributor_address: BASE_LAYER_REVENUE_COLLECTOR,
          to: TC_RESERVE_MODULE,
          memo: 'RESERVE',
          id: 'DEF456'
        })
      ]
    }
  }, {
    blockTime: '2026-04-30T18:43:14.000Z',
    source: 'test'
  });

  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].tx_id, 'DEF456');
  assert.equal(parsed.events[0].amount_rune, 5.9264);
  assert.equal(parsed.scan.transfer_event_count, 0);
  assert.equal(parsed.scan.reserve_event_count, 1);
  assert.equal(parsed.scan.reserve_only_event_count, 1);
});

test('parseRujiraReservePaymentBlock does not label an unmatched transfer as RESERVE', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    BASE_LAYER_REVENUE_COLLECTOR,
    TC_RESERVE_MODULE,
    parseRujiraReservePaymentBlock
  } = await import('../src/shared/rujira-reserve-payments.js');

  const parsed = parseRujiraReservePaymentBlock(25983022, {
    result: {
      finalize_block_events: [
        event('transfer', {
          amount: '659312000rune',
          sender: BASE_LAYER_REVENUE_COLLECTOR,
          recipient: TC_RESERVE_MODULE,
          mode: 'EndBlock'
        })
      ]
    }
  }, {
    blockTime: '2026-04-30T18:55:06.472Z',
    source: 'test'
  });

  assert.equal(parsed.events.length, 0);
  assert.equal(parsed.scan.transfer_event_count, 1);
  assert.equal(parsed.scan.reserve_event_count, 0);
  assert.equal(parsed.scan.unmatched_transfer_event_count, 1);
});

test('parseRujiraReservePaymentSchedule finds the collector in a shared scheduler entry', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    BASE_LAYER_REVENUE_COLLECTOR,
    parseRujiraReservePaymentSchedule
  } = await import('../src/shared/rujira-reserve-payments.js');

  const schedule = parseRujiraReservePaymentSchedule({
    schedules: [{
      height: '27184778',
      msgs: [
        {
          sender: 'thor1unrelated',
          after: '100',
          msg: Buffer.from(JSON.stringify({ run: {} })).toString('base64')
        },
        {
          sender: BASE_LAYER_REVENUE_COLLECTOR,
          after: '100',
          msg: Buffer.from(JSON.stringify({ run: {} })).toString('base64')
        }
      ]
    }]
  });

  assert.deepEqual(schedule, {
    height: 27184778,
    after: 100,
    cadence: 101
  });
});

test('buildRujiraReservePaymentScheduleCandidates keeps a rolling recovery window', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildRujiraReservePaymentScheduleCandidates } = await import('../src/shared/rujira-reserve-payments.js');

  const heights = buildRujiraReservePaymentScheduleCandidates({
    anchorHeight: 1101,
    stopHeight: 1000,
    cadence: 101,
    minHeight: 1,
    limit: 4
  });

  assert.deepEqual(heights, [697, 798, 899, 1000]);
});

test('schedule range candidates resume an outage from the oldest unscanned height', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildRujiraReservePaymentScheduleRangeCandidates } = await import('../src/shared/rujira-reserve-payments.js');

  const heights = buildRujiraReservePaymentScheduleRangeCandidates({
    anchorHeight: 1101,
    startHeight: 1000,
    stopHeight: 100000,
    cadence: 101,
    limit: 4
  });

  assert.deepEqual(heights, [1000, 1101, 1202, 1303]);
});

test('live scheduler phase recovers the July 26 heights missed by the fixed phase scanner', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { buildRujiraReservePaymentScheduleCandidates } = await import('../src/shared/rujira-reserve-payments.js');

  const heights = buildRujiraReservePaymentScheduleCandidates({
    anchorHeight: 27184778,
    stopHeight: 27183780,
    cadence: 101,
    minHeight: 25982820,
    limit: 300
  });

  assert.equal(heights.includes(27160134), true);
  assert.equal(heights.includes(27173769), true);
  assert.equal(heights.includes(27160076), false);
  assert.equal((27160134 - 25982820) % 101, 58);
});

test('payment block processing keeps the known catch-up repair pending until both destinations exist', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { processRujiraReservePaymentBlocks } = await import('../src/shared/rujira-reserve-payments.js');
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (/select height, block_time, source, attempts/i.test(sql)) {
        return { rows: [] };
      }
      return { rows: [], rowCount: 0 };
    }
  };

  const result = await processRujiraReservePaymentBlocks(client, { limit: 1 });

  assert.equal(result.selected, 0);
  assert.match(queries[0].sql, /insert into rujira_reserve_payment_blocks/i);
  assert.match(queries[0].sql, /status = 'pending'/i);
  assert.deepEqual(queries[0].params.slice(0, 4), [
    27545366,
    '2026-08-23T10:33:08.290494566Z',
    '220940513333',
    '110470256667'
  ]);
});

test('legacy fallback survives a cooled-down Midgard candidate lane and continues RPC settlement work', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { runRujiraReservePaymentsLegacyIngestion } = await import(
    '../src/shared/rujira-reserve-payments.js'
  );
  const calls = [];

  const result = await runRujiraReservePaymentsLegacyIngestion({}, {}, {
    ingestMidgardCandidates: async () => {
      calls.push('midgard');
      throw new Error('Provider THORChain Midgard is cooling down after a 500 response');
    },
    ingestScheduledCandidates: async () => {
      calls.push('scheduled');
      return { selected: 1 };
    },
    processBlocks: async () => {
      calls.push('blocks');
      return { events: 2 };
    },
    refreshPrices: async () => {
      calls.push('prices');
      return { priced_events: 2 };
    }
  });

  assert.deepEqual(calls, ['midgard', 'scheduled', 'blocks', 'prices']);
  assert.match(result.midgard_candidates.error, /cooling down after a 500 response/);
  assert.equal(result.block_scan.events, 2);
});

test('legacy fallback preserves completed settlement work when Midgard pricing is cooled down', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { runRujiraReservePaymentsLegacyIngestion } = await import(
    '../src/shared/rujira-reserve-payments.js'
  );

  const result = await runRujiraReservePaymentsLegacyIngestion({}, {}, {
    ingestMidgardCandidates: async () => ({ heights: 1 }),
    ingestScheduledCandidates: async () => ({ selected: 1 }),
    processBlocks: async () => ({ events: 2 }),
    refreshPrices: async () => {
      throw new Error('Provider THORChain Midgard is cooling down during price refresh');
    }
  });

  assert.equal(result.block_scan.events, 2);
  assert.match(result.pricing.error, /cooling down during price refresh/);
});

test('Midgard candidate polling skips when WS coverage is contiguous and runs on WS generation change or 24h reconcile', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { ingestRujiraReservePaymentMidgardCandidates } = await import(
    '../src/shared/rujira-reserve-payments.js'
  );

  const nowMs = Date.parse('2026-10-20T12:00:00Z');
  function createStubClient(syncState, collectorState) {
    const saved = [];
    return {
      saved,
      async query(sql, params = []) {
        if (sql.includes('from rujira_reserve_payment_sync_state')) {
          return { rows: syncState ? [syncState] : [] };
        }
        if (sql.includes('from app_layer_collector_event_state')) {
          return { rows: collectorState ? [collectorState] : [] };
        }
        if (sql.includes('insert into "rujira_reserve_payment_sync_state"')) {
          saved.push({
            sync_key: params[0],
            complete: params[3],
            stats_json: JSON.parse(params[6])
          });
        }
        return { rows: [], rowCount: 1 };
      }
    };
  }

  let fetchCount = 0;
  const fetchActions = async () => {
    fetchCount += 1;
    return { actions: [], meta: { nextPageToken: '' } };
  };

  // Contiguous WS coverage with matching generation within 24h -> 0 Midgard calls.
  const skippedClient = createStubClient(
    {
      next_page_token: '',
      complete: true,
      rate_limited_until: null,
      updated_at: '2026-10-20T06:00:00Z',
      stats_json: {
        ws_generation: 4,
        last_midgard_scan_at: '2026-10-20T06:00:00Z'
      }
    },
    {
      last_height: 28000500,
      last_block_time: '2026-10-20T11:59:50Z',
      generation: 4,
      contiguous_blocks: 120
    }
  );
  const skipped = await ingestRujiraReservePaymentMidgardCandidates(skippedClient, {
    now: nowMs,
    fetchActions
  });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'ws_contiguous');
  assert.equal(fetchCount, 0);

  // WS reconnect/gap bumps generation -> triggers immediate Midgard head refresh.
  const gapClient = createStubClient(
    {
      next_page_token: '',
      complete: true,
      rate_limited_until: null,
      updated_at: '2026-10-20T06:00:00Z',
      stats_json: {
        ws_generation: 4,
        last_midgard_scan_at: '2026-10-20T06:00:00Z'
      }
    },
    {
      last_height: 28000600,
      last_block_time: '2026-10-20T11:59:50Z',
      generation: 5,
      contiguous_blocks: 20
    }
  );
  const afterGap = await ingestRujiraReservePaymentMidgardCandidates(gapClient, {
    now: nowMs,
    fetchActions
  });
  assert.equal(afterGap.skipped, undefined);
  assert.equal(afterGap.pages, 1);
  assert.equal(afterGap.ws_generation, 5);
  assert.equal(fetchCount, 1);
  assert.equal(gapClient.saved.at(-1).stats_json.ws_generation, 5);
  assert.equal(gapClient.saved.at(-1).stats_json.last_midgard_scan_at, '2026-10-20T12:00:00.000Z');

  // 24h elapsed since last reconcile -> runs periodic reconciliation even with contiguous WS.
  const reconcileClient = createStubClient(
    {
      next_page_token: '',
      complete: true,
      rate_limited_until: null,
      updated_at: '2026-10-19T11:00:00Z',
      stats_json: {
        ws_generation: 5,
        last_midgard_scan_at: '2026-10-19T11:00:00Z'
      }
    },
    {
      last_height: 28000600,
      last_block_time: '2026-10-20T11:59:50Z',
      generation: 5,
      contiguous_blocks: 14000
    }
  );
  const reconciled = await ingestRujiraReservePaymentMidgardCandidates(reconcileClient, {
    now: nowMs,
    fetchActions
  });
  assert.equal(reconciled.pages, 1);
  assert.equal(fetchCount, 2);
});

test('saveParsedRujiraReservePaymentBlock keeps DB rune_price_usd=0 and emits post-commit spot preview + wake ONLY on live WS (H8)', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const {
    BASE_LAYER_REVENUE_COLLECTOR,
    TC_RESERVE_MODULE,
    THORCHAIN_POL_FUND,
    saveParsedRujiraReservePaymentBlock
  } = await import('../src/shared/rujira-reserve-payments.js');

  const blockHeight = 28965600;
  const blockTime = '2026-12-05T17:20:06.000Z';
  const liveBlockPayload = {
    block: { header: { height: String(blockHeight), time: blockTime } },
    result_finalize_block: {
      events: [],
      tx_results: [
        {
          code: 0,
          events: [
            {
              type: 'transfer',
              attributes: [
                { key: 'sender', value: BASE_LAYER_REVENUE_COLLECTOR },
                { key: 'recipient', value: TC_RESERVE_MODULE },
                { key: 'amount', value: '10000000000rune' }
              ]
            },
            {
              type: 'reserve',
              attributes: [
                { key: 'contributor_address', value: BASE_LAYER_REVENUE_COLLECTOR },
                { key: 'to', value: TC_RESERVE_MODULE },
                { key: 'amount', value: '10000000000rune' },
                { key: 'memo', value: 'RESERVE' }
              ]
            },
            {
              type: 'transfer',
              attributes: [
                { key: 'sender', value: BASE_LAYER_REVENUE_COLLECTOR },
                { key: 'recipient', value: THORCHAIN_POL_FUND },
                { key: 'amount', value: '5000000000rune' }
              ]
            }
          ]
        }
      ]
    }
  };

  function createTrackingClient({ coreRow = null } = {}) {
    const log = [];
    const notifications = [];
    return {
      log,
      notifications,
      async query(sql, params = []) {
        const normalized = sql.trim().toLowerCase();
        if (normalized.startsWith('select pg_notify')) {
          log.push(`notify:${params[0]}`);
          notifications.push({ channel: params[0], payload: JSON.parse(params[1]), raw: params[1] });
          return { rows: [] };
        }
        if (normalized.includes('from api_read_models')) {
          log.push('read_thornode_core');
          return { rows: coreRow ? [coreRow] : [] };
        }
        if (normalized === 'begin' || normalized === 'commit' || normalized === 'rollback') {
          log.push(normalized);
          return { rows: [] };
        }
        if (normalized.includes('insert into "rujira_reserve_payment_events"')) {
          log.push('upsert_events');
          return { rows: [], rowCount: 2 };
        }
        if (normalized.includes('insert into "rujira_reserve_payment_blocks"')) {
          log.push('mark_block_fetched');
          return { rows: [], rowCount: 1 };
        }
        if (normalized.includes('select count(*)::bigint as deleted_count')) {
          return { rows: [{ deleted_count: '0' }] };
        }
        return { rows: [], rowCount: 1 };
      }
    };
  }

  // 1. Live WS persistence reads cached thornode-core:v1 spot price and notifies strictly post-commit.
  const liveClient = createTrackingClient({
    coreRow: {
      model_key: 'thornode-core:v1',
      schema_version: 4,
      etag: '"core-etag"',
      generated_at: '2026-12-05T17:19:55.000Z',
      source_updated_at: '2026-12-05T17:19:50.000Z',
      fresh_until: '2026-12-05T17:25:00.000Z',
      published_at: '2026-12-05T17:19:55.000Z',
      payload_json: {
        network: { rune_price_in_tor: '185000000' },
        field_meta: { network: { fetched_at: '2026-12-05T17:19:45.000Z' } }
      }
    }
  });

  const parsed = await saveParsedRujiraReservePaymentBlock(
    liveClient,
    blockHeight,
    liveBlockPayload,
    { blockTime, source: 'liquify-ws', liveWakeEnabled: true }
  );

  // DB rows MUST keep rune_price_usd = 0 untouched for canonical pricing sweeps.
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.events.every((event) => event.rune_price_usd === 0 && event.amount_usd === 0), true);

  // Notifications must happen strictly AFTER commit and block-fetched persistence.
  const commitIdx = liveClient.log.indexOf('commit');
  const markIdx = liveClient.log.indexOf('mark_block_fetched');
  const notifyIdx = liveClient.log.findIndex((entry) => entry.startsWith('notify:'));
  assert.ok(commitIdx >= 0 && markIdx > commitIdx && notifyIdx > markIdx);

  assert.equal(liveClient.notifications.length, 2);
  const [previewNotif, wakeNotif] = liveClient.notifications;
  assert.equal(previewNotif.channel, 'boonetools_model_revisions');
  assert.ok(Buffer.byteLength(previewNotif.raw, 'utf8') <= 1_200);
  assert.equal(previewNotif.payload.event, 'app_layer_preview');
  assert.equal(previewNotif.payload.kind, 'reserve_payment');
  assert.equal(previewNotif.payload.height, blockHeight);
  assert.equal(previewNotif.payload.spot_rune_price_usd, 1.85);
  assert.equal(previewNotif.payload.spot_price_as_of, '2026-12-05T17:19:45.000Z');
  assert.equal(previewNotif.payload.summary.amount_rune, 150);
  assert.equal(previewNotif.payload.summary.reserve_rune, 100);
  assert.equal(previewNotif.payload.summary.pol_rune, 50);

  assert.equal(wakeNotif.channel, 'boonetools_work_wake');
  assert.equal(wakeNotif.payload.kind, 'app_layer');
  assert.equal(wakeNotif.payload.height, blockHeight);
  assert.equal(wakeNotif.payload.balanceDirty, true);
  assert.deepEqual(wakeNotif.payload.dirtyCollectors, ['base']);

  // 2. Backfill/repair MUST NOT emit previews or wakes.
  const backfillClient = createTrackingClient();
  await saveParsedRujiraReservePaymentBlock(
    backfillClient,
    blockHeight,
    liveBlockPayload,
    { blockTime, source: 'backfill', liveWakeEnabled: true }
  );
  assert.equal(backfillClient.notifications.length, 0);

  // 3. Missing thornode-core:v1 leaves spot_rune_price_usd null (USD PENDING).
  const unpricedClient = createTrackingClient({ coreRow: null });
  await saveParsedRujiraReservePaymentBlock(
    unpricedClient,
    blockHeight,
    liveBlockPayload,
    { blockTime, source: 'liquify-ws', liveWakeEnabled: true }
  );
  assert.equal(unpricedClient.notifications[0].payload.spot_rune_price_usd, null);
  assert.equal(unpricedClient.notifications[0].payload.spot_price_as_of, null);
});
