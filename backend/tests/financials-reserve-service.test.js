import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { repairFinancialReserveEmissions } from '../src/shared/financials-reserve-service.js';

const METHOD = 'historical-reserve-formula-v1';
const observation = (height, overrides = {}) => ({ schemaVersion: 1, height,
  reserveDeltaE8: '9995178', afterRewardsDeltaE8: '0', rewardTransfersE8: '282329907',
  rewardEventCount: 1, configChanges: [], ...overrides });
const row = (height, overrides) => ({ height: String(height), reserve_observation: observation(height, overrides) });
const anchor = (height) => ({ height, reserveBalanceE8: '2534440071363139', version: '3.20.3',
  emissionCurve: '100000', reserveMaxCapE8: '0', blocksPerYear: '5256000' });

function database(rows) {
  const writes = [];
  const failures = [];
  const reads = [];
  return { writes, failures, reads, failureWrites: 0,
    async query(sql, values) {
      if (/select height::text/.test(sql)) { reads.push(values); return { rows }; }
      if (/set reserve_emissions_e8/.test(sql)) {
        const incoming = JSON.parse(values[0]); writes.push(...incoming); return { rowCount: incoming.length };
      }
      if (/set emissions_evidence/.test(sql)) {
        this.failureWrites++;
        const incoming = JSON.parse(values[0]); failures.push(...incoming); return { rowCount: incoming.length };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }
  };
}

test('one verified anchor reconstructs a contiguous chunk and persists method plus evidence atomically', async () => {
  const db = database([row(28204118), row(28204117), row(28204116)]);
  const anchors = [];
  const result = await repairFinancialReserveEmissions(db, { fetchAnchor: async (height) => { anchors.push(height); return anchor(height); } });
  assert.deepEqual(anchors, [28204118]);
  assert.equal(result.reconstructed, 3);
  assert.equal(db.writes.length, 3);
  assert.equal(db.writes[0].reserve_emissions_e8, '4822');
  assert.equal(db.writes[0].emissions_method, METHOD);
  assert.equal(db.writes[0].emissions_evidence.anchor.height, 28204118);
  assert.equal(db.writes[0].emissions_evidence.reserve_before_rewards_e8, '2534440353693046');
});

test('the live tail waits to share one anchor while backlog and aged tails proceed', async () => {
  const nowMs = Date.parse('2026-10-30T03:00:00Z');
  const live = (height, ageMs) => ({ ...row(height), block_time_s: (nowMs - ageMs) / 1000 });
  const repair = async (rows) => {
    const anchors = [];
    const result = await repairFinancialReserveEmissions(database(rows), { now: () => nowMs,
      fetchAnchor: async (height) => { anchors.push(height); return anchor(height); } });
    return { anchors, result };
  };

  // Two fresh live blocks wait; the older backlog island still gets its anchor.
  const waiting = await repair([live(28204120, 6_000), live(28204119, 12_000), row(28204110), row(28204109)]);
  assert.deepEqual(waiting.anchors, [28204110]);
  assert.equal(waiting.result.waiting, 2);
  assert.equal(waiting.result.complete, true);

  // A tail that has waited long enough, or grown to a full batch, is anchored once.
  const aged = await repair([live(28204120, 6_000), live(28204119, 301_000)]);
  assert.deepEqual(aged.anchors, [28204120]);
  const full = await repair(Array.from({ length: 50 }, (_, index) => live(28204150 - index, 6_000)));
  assert.deepEqual(full.anchors, [28204150]);
  assert.equal(full.result.reconstructed, 50);
});

test('a repeated unsupported observation is deferred in one bounded database write', async () => {
  const db = database(Array.from({ length: 100 }, (_, offset) => row(28204118 - offset, { rewardEventCount: 0 })));
  const result = await repairFinancialReserveEmissions(db, { fetchAnchor: async () => { throw new Error('must not acquire'); } });
  assert.equal(result.deferred, 100);
  assert.equal(db.failureWrites, 1);
});

test('gaps are never extrapolated across: each disjoint chunk obtains its own verified anchor', async () => {
  const db = database([row(28204118), row(28204117), row(28204115)]);
  const anchors = [];
  await repairFinancialReserveEmissions(db, { fetchAnchor: async (height) => { anchors.push(height); return anchor(height); } });
  assert.deepEqual(anchors, [28204118, 28204115]);
  assert.equal(db.writes.length, 3);
});

test('a malformed observation or config transition is deferred without starving older valid chunks', async () => {
  const db = database([row(28204118), row(28204117, { configChanges: [{ type: 'version', version: '3.20.3' }] }),
    row(28204116), row(28204115, { reserveDeltaE8: 'bad' }), row(28204114)]);
  const anchors = [];
  const result = await repairFinancialReserveEmissions(db, { fetchAnchor: async (height) => { anchors.push(height); return anchor(height); } });
  assert.deepEqual(anchors, [28204118, 28204116, 28204114]);
  assert.equal(result.reconstructed, 3);
  assert.deepEqual(db.failures.map((item) => item.height), [28204117, 28204115]);
  assert.ok(db.failures.every((item) => item.emissions_evidence.retry_after));
});

test('the reviewed 3.21.0 upgrade block is reconstructed inside one verified chunk', async () => {
  // Production observations around the 3.20.3 -> 3.21.0 upgrade at 28366100.
  const db = database([
    row(28366101, { reserveDeltaE8: '25995328', rewardTransfersE8: '386376606' }),
    row(28366100, { reserveDeltaE8: '-79694928482546', rewardTransfersE8: '3841376895',
      configChanges: [{ type: 'version', version: '3.21.0' }] }),
    row(28366099, { reserveDeltaE8: '1995175', rewardTransfersE8: '5086087' })
  ]);
  const anchors = [];
  const result = await repairFinancialReserveEmissions(db, { fetchAnchor: async (height) => {
    anchors.push(height);
    return { ...anchor(height), reserveBalanceE8: '2456239632252315', version: '3.21.0' };
  } });
  assert.deepEqual(anchors, [28366101]);
  assert.equal(result.deferred, 0);
  assert.equal(result.reconstructed, 3);
  assert.deepEqual(db.failures, []);
  assert.deepEqual(db.writes.map((item) => [item.height, item.reserve_emissions_e8]),
    [[28366101, '4673'], [28366100, '4673'], [28366099, '4825']]);
});

test('3.21.5 observations and its actual 3.21.3 transition recover without deferral', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/financials-reserve-3215.json', import.meta.url)));
  const db = database(fixture.observations.map(observed => row(observed.height, observed)));
  const anchors = [];
  const result = await repairFinancialReserveEmissions(db, { fetchAnchor: async height => {
    anchors.push(height);
    return fixture.anchor;
  } });
  assert.deepEqual(anchors, [fixture.anchor.height]);
  assert.equal(result.reconstructed, 100);
  assert.equal(result.deferred, 0);
  assert.deepEqual(db.failures, []);
  assert.equal(db.writes.length, 100);
  assert.ok(db.writes.every(write => write.reserve_emissions_e8 === '4703'));
});

test('3.21.6 and 3.22.0 transition chunks recover without deferral', async () => {
  const db = database([
    row(29048001, { reserveDeltaE8: '173544546', rewardTransfersE8: '1271354042' }),
    row(29048000, { reserveDeltaE8: '-8047118799582', rewardTransfersE8: '1254432785',
      configChanges: [{ type: 'version', version: '3.22.0' }] }),
    row(29047999, { reserveDeltaE8: '25995227', rewardTransfersE8: '1255453907' })
  ]);
  const anchors = [];
  const result = await repairFinancialReserveEmissions(db, { fetchAnchor: async height => {
    anchors.push(height);
    return { ...anchor(height), reserveBalanceE8: '2500764223769380', version: '3.22.0' };
  } });
  assert.deepEqual(anchors, [29048001]);
  assert.equal(result.reconstructed, 3);
  assert.equal(result.deferred, 0);
  assert.deepEqual(db.failures, []);
  assert.deepEqual(db.writes.map(write => [write.height, write.reserve_emissions_e8]),
    [[29048001, '4758'], [29048000, '4758'], [29047999, '4773']]);
});

test('3.22.2 and 3.22.3 transition chunks recover without deferral', async () => {
  const db = database([
    row(29133197, { reserveDeltaE8: '7995221', rewardTransfersE8: '154840961' }),
    row(29133196, { reserveDeltaE8: '9995221', rewardTransfersE8: '311141086',
      configChanges: [{ type: 'version', version: '3.22.3' }] }),
    row(29133195, { reserveDeltaE8: '11995221', rewardTransfersE8: '314928752' }),
    row(29124246, { reserveDeltaE8: '1995221', rewardTransfersE8: '2836445' }),
    row(29124245, { reserveDeltaE8: '1995221', rewardTransfersE8: '7685390',
      configChanges: [{ type: 'version', version: '3.22.2' }] }),
    row(29124244, { reserveDeltaE8: '9995220', rewardTransfersE8: '373318348' })
  ]);
  const anchors = [];
  const result = await repairFinancialReserveEmissions(db, { fetchAnchor: async height => {
    anchors.push(height);
    return height === 29133197
      ? { ...anchor(height), reserveBalanceE8: '2511725787308208', version: '3.22.3' }
      : { ...anchor(height), reserveBalanceE8: '2511595175878384', version: '3.22.2' };
  } });
  assert.deepEqual(anchors, [29133197, 29124246]);
  assert.equal(result.reconstructed, 6);
  assert.equal(result.deferred, 0);
  assert.deepEqual(db.failures, []);
  assert.deepEqual(db.writes.map(write => [write.height, write.reserve_emissions_e8]), [
    [29133197, '4779'], [29133196, '4779'], [29133195, '4779'],
    [29124246, '4779'], [29124245, '4779'], [29124244, '4779']
  ]);
});

test('unsupported anchored versions fail closed and are deferred while an older supported chunk can complete', async () => {
  const db = database([row(28204118), row(28204116)]);
  const result = await repairFinancialReserveEmissions(db, { fetchAnchor: async (height) => ({ ...anchor(height),
    version: height === 28204118 ? '3.23.0' : '3.20.3' }) });
  assert.equal(result.reconstructed, 1);
  assert.equal(db.writes[0].height, 28204116);
  assert.equal(db.failures[0].height, 28204118);
  assert.match(db.failures[0].emissions_evidence.error, /Unsupported/);
});

test('ordinary provider failure preserves previous chunks and is not mislabeled as bad block evidence', async () => {
  const db = database([row(28204118), row(28204116)]);
  await assert.rejects(repairFinancialReserveEmissions(db, { fetchAnchor: async (height) => {
    if (height === 28204116) throw new Error('provider cooling down');
    return anchor(height);
  } }), /cooling down/);
  assert.equal(db.writes.length, 1);
  assert.equal(db.failures.length, 0);
});

test('a deferred backlog is not starved by the newest live blocks when anchors exhaust the budget', async () => {
  // After the 3.21.0 deferral, every pass's newest-first chunk was a few dozen
  // fresh blocks; one slow anchor spent the budget and the backlog never ran.
  const live = [28411700, 28411699].map((height) => row(height));
  const backlog = Array.from({ length: 6 }, (_, offset) => row(28400000 - offset));
  const db = database([...live, ...backlog]);
  let clock = 0;
  const anchors = [];
  const result = await repairFinancialReserveEmissions(db, { now: () => clock, budgetMs: 20_000,
    fetchAnchor: async (height) => { anchors.push(height); clock += 30_000; return anchor(height); } });
  assert.deepEqual(anchors, [28400000], 'the largest contiguous chunk is anchored first');
  assert.equal(result.reconstructed, 6);
  assert.deepEqual(db.writes.map((item) => item.height), backlog.map((item) => Number(item.height)));
});

test('cancellation and chunk budgets bound anchor work, and explicit date filters reach the query', async () => {
  const db = database([row(28204118), row(28204116)]);
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const canceled = await repairFinancialReserveEmissions(db, { signal: controller.signal,
    fetchAnchor: async (height) => { calls++; return anchor(height); } });
  assert.equal(calls, 0);
  assert.equal(canceled.reconstructed, 0);
  const limited = await repairFinancialReserveEmissions(db, { maxChunks: 1, from: 1791331200,
    fetchAnchor: async (height) => { calls++; return anchor(height); } });
  assert.equal(limited.reconstructed, 1);
  assert.equal(calls, 1);
  assert.equal(db.reads.at(-1)[1], 1791331200);
});

test('F9-M forward-replays with zero RPC anchors inside the checksum window, then verifies hourly and rolls back on mismatch', async () => {
  const startMs = Date.parse('2026-10-30T03:00:00Z');
  const prevAnchor = anchor(28204115);
  const prevEvidence = {
    method: METHOD,
    anchor: prevAnchor,
    post_block_reserve_balance_e8: prevAnchor.reserveBalanceE8,
    verified_anchor_height: 28204115,
    verified_anchor_at: new Date(startMs).toISOString(),
    reconstructed_at: new Date(startMs).toISOString()
  };
  const nextRows = [
    { ...row(28204118), block_time_s: (startMs + 6 * 60_000) / 1000 },
    { ...row(28204117), block_time_s: (startMs + 5 * 60_000) / 1000 },
    { ...row(28204116), block_time_s: (startMs + 1 * 60_000) / 1000, prev_height: '28204115', prev_evidence: prevEvidence }
  ];

  // Case 1: Within 1h / 720-block checksum window -> forward replay with 0 RPC calls!
  const dbForward = database(nextRows);
  let rpcCalls = 0;
  const fwdResult = await repairFinancialReserveEmissions(dbForward, {
    now: () => startMs + 10 * 60_000,
    liveBatchBlocks: 3,
    fetchAnchor: async () => { rpcCalls++; throw new Error('must not call RPC inside checksum window'); }
  });
  assert.equal(rpcCalls, 0);
  assert.equal(fwdResult.reconstructed, 3);
  assert.equal(fwdResult.forwardReplayed, 3);
  assert.equal(dbForward.writes.length, 3);
  assert.equal(dbForward.writes[0].emissions_evidence.verified_anchor_height, 28204115);
  assert.equal(dbForward.writes[0].emissions_evidence.forward_from_height, 28204115);
  const expectedPost28204118 = (BigInt(prevAnchor.reserveBalanceE8) + 3n * 9995178n).toString();
  assert.equal(dbForward.writes.find(w => w.height === 28204118).emissions_evidence.post_block_reserve_balance_e8, expectedPost28204118);

  // Case 2: After 1h elapsed -> periodic RPC checksum runs and matches -> resets verified_anchor_height!
  const dbChecksumOk = database(nextRows);
  const checksumAnchors = [];
  const okResult = await repairFinancialReserveEmissions(dbChecksumOk, {
    now: () => startMs + 65 * 60_000,
    liveBatchBlocks: 3,
    fetchAnchor: async (h) => {
      checksumAnchors.push(h);
      return { ...anchor(h), reserveBalanceE8: expectedPost28204118 };
    }
  });
  assert.deepEqual(checksumAnchors, [28204118]);
  assert.equal(okResult.checksumsVerified, 1);
  assert.equal(okResult.reconstructed, 3);
  assert.equal(dbChecksumOk.writes[0].emissions_evidence.verified_anchor_height, 28204118);

  // Case 3: Checksum mismatch -> falls back to exact backward replay and invalidates unverified intermediate blocks!
  const mismatchPrevEvidence = {
    ...prevEvidence,
    verified_anchor_height: 28204100 // intermediate unverified blocks 28204101..28204115 exist
  };
  const mismatchRows = [
    { ...row(28204118), block_time_s: (startMs + 6 * 60_000) / 1000 },
    { ...row(28204117), block_time_s: (startMs + 5 * 60_000) / 1000 },
    { ...row(28204116), block_time_s: (startMs + 1 * 60_000) / 1000, prev_height: '28204115', prev_evidence: mismatchPrevEvidence }
  ];
  const invalidations = [];
  const baseDb = database(mismatchRows);
  const mismatchDb = {
    ...baseDb,
    async query(sql, values) {
      if (/set reserve_emissions_e8 = null/i.test(sql)) {
        invalidations.push(values);
        return { rowCount: 15 };
      }
      return baseDb.query(sql, values);
    }
  };
  const alteredBalance = (BigInt(expectedPost28204118) + 99999999999n).toString();
  const mismatchResult = await repairFinancialReserveEmissions(mismatchDb, {
    now: () => startMs + 65 * 60_000,
    liveBatchBlocks: 3,
    fetchAnchor: async (h) => ({ ...anchor(h), reserveBalanceE8: alteredBalance })
  });
  assert.equal(mismatchResult.checksumMismatches, 1);
  assert.equal(mismatchResult.reconstructed, 3);
  assert.equal(baseDb.writes[0].emissions_evidence.checksum_mismatch.expectedBalanceE8, expectedPost28204118);
  assert.equal(baseDb.writes[0].emissions_evidence.checksum_mismatch.actualBalanceE8, alteredBalance);
  assert.equal(invalidations.length, 1, 'intermediate unverified forward-replayed blocks invalidated for re-anchor');
  assert.equal(invalidations[0][0], 28204100);
  assert.equal(invalidations[0][1], 28204116);
});

test('Phase 3a: anchored live tail replays immediately with 0 RPC bypassing RESERVE_LIVE_BATCH_BLOCKS=50 while unanchored/checksum tails stay gated', async () => {
  const startMs = Date.parse('2026-10-30T03:00:00Z');
  const prevAnchor = anchor(28204115);
  const prevEvidence = {
    method: METHOD,
    anchor: prevAnchor,
    post_block_reserve_balance_e8: prevAnchor.reserveBalanceE8,
    verified_anchor_height: 28204115,
    verified_anchor_at: new Date(startMs).toISOString(),
    reconstructed_at: new Date(startMs).toISOString()
  };

  // Single 5-second-old block with valid prevAnchor, zero configChanges, !needsChecksum -> immediate 0-RPC forward replay!
  const singleAnchoredRow = [
    { ...row(28204116), block_time_s: (startMs + 5_000) / 1000, prev_height: '28204115', prev_evidence: prevEvidence }
  ];
  const dbImmediate = database(singleAnchoredRow);
  let rpcCalls = 0;
  const resImmediate = await repairFinancialReserveEmissions(dbImmediate, {
    now: () => startMs + 10_000,
    // Default liveBatchBlocks = 50, liveBatchMaxWaitMs = 5m
    fetchAnchor: async () => { rpcCalls++; throw new Error('must not call RPC on immediate forward replay'); }
  });
  assert.equal(rpcCalls, 0);
  assert.equal(resImmediate.waiting, undefined);
  assert.equal(resImmediate.reconstructed, 1);
  assert.equal(resImmediate.forwardReplayed, 1);
  assert.equal(dbImmediate.writes.length, 1);

  // Same 1 fresh block when hourly checksum IS due (>=60m) -> stays gated on batch budget instead of firing an unbatched RPC call.
  const dbChecksumDue = database(singleAnchoredRow);
  const resChecksumDue = await repairFinancialReserveEmissions(dbChecksumDue, {
    now: () => startMs + 65 * 60_000,
    fetchAnchor: async () => { rpcCalls++; return anchor(28204116); }
  });
  // Note: block_time_s was startMs+5s, so newestWaitedMs > 5m here; test with a fresh block at startMs+65m-5s!
  const freshChecksumDueRow = [
    { ...row(28204116), block_time_s: (startMs + 65 * 60_000 - 5_000) / 1000, prev_height: '28204115', prev_evidence: prevEvidence }
  ];
  rpcCalls = 0;
  const dbFreshChecksum = database(freshChecksumDueRow);
  const resFreshChecksum = await repairFinancialReserveEmissions(dbFreshChecksum, {
    now: () => startMs + 65 * 60_000,
    fetchAnchor: async () => { rpcCalls++; return anchor(28204116); }
  });
  assert.equal(rpcCalls, 0, 'fresh 1-block tail with due checksum waits for batch budget');
  assert.equal(resFreshChecksum.waiting, 1);
  assert.equal(resFreshChecksum.reconstructed, 0);

  // Fresh 1-block tail with a reviewed configChange -> stays gated on batch budget (needs RPC anchor).
  const configRow = [
    { ...row(28204116, { configChanges: [{ type: 'version', version: '3.21.0' }] }),
      block_time_s: (startMs + 5_000) / 1000, prev_height: '28204115', prev_evidence: prevEvidence }
  ];
  const dbConfig = database(configRow);
  const resConfig = await repairFinancialReserveEmissions(dbConfig, {
    now: () => startMs + 10_000,
    fetchAnchor: async () => { rpcCalls++; return anchor(28204116); }
  });
  assert.equal(rpcCalls, 0);
  assert.equal(resConfig.waiting, 1);
  assert.equal(resConfig.reconstructed, 0);
  assert.ok(resChecksumDue);
});
